import {
  PostStockBuyReq,
  PostStockReturnReq,
  PostStockSellReq,
  PostStocksQuoteReq,
} from '@spindle/shared/api/stocks';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import type { Address } from 'viem';
import { z } from 'zod';
import { auditLog } from '../../db/schema';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { logger } from '../../lib/logger';
import { rateLimit } from '../../lib/ratelimit';
import { requireAdmin, requireFreshAuth, requireSession } from '../auth/middleware';
import { chainDeps } from '../relay/orders';
import { receiptHasStubDeposit } from '../relay/stub';
import { requireStocksEnabled, stocksSettings } from './chain';
import { chainQuoteDeps, quote } from './quote';
import { getStock, listAll, listEnabled, stockDb, upsertVerified } from './service';
import { buy, requestStatus, sell, sendBack } from './trade';
import { poolsFor } from './verify';

export type StockAuth = {
  /** Session required; also enforces CSRF on unsafe methods. */
  session: MiddlewareHandler<Env>;
  admin: MiddlewareHandler<Env>;
  /** Recent wallet signature, for admin changes. */
  fresh: MiddlewareHandler<Env>;
};

const sessionAddress = (c: Context<Env>): string => {
  const addr = c.get('user')?.address ?? c.get('session')?.address;
  if (!addr) throw new AppError('UNAUTHENTICATED', 'sign in required');
  return addr;
};

const PutBody = z.object({
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  enabled: z.boolean().default(true),
  /** Pins this fee tier's pool instead of keeping the current pin (or, for a new token, the deepest pool). */
  poolFee: z.union([z.literal(100), z.literal(500), z.literal(3000), z.literal(10000)]).optional(),
});

const byUser = (c: Context<Env>) => c.get('user')?.address ?? c.get('session')?.address ?? '';
/** Each buy, sell or send-back quote asks Relay or the stocks chain; a person needs a handful per trade. */
const tradeLimit = rateLimit({ name: 'stocks_trade', key: byUser, points: 60, windowSec: 600 });
/** The web polls a request every 3 s while a trade is in flight (about 200 calls in 10 minutes). */
const statusLimit = rateLimit({ name: 'stocks_status', key: byUser, points: 400, windowSec: 600 });
/** Each pool quote is several stocks-chain reads; twice the trade limit leaves room to compare amounts. */
const quoteLimit = rateLimit({ name: 'stocks_quote', key: byUser, points: 120, windowSec: 600 });

/**
 * Same row shape and action naming as the admin module's `audit()`, but written through `stockDb`, the handle the
 * stock row itself goes through (both are the app's `db` in production; the stocks tests point `stockDb` at theirs).
 */
const auditStockPut = (c: Context<Env>, subject: string, details: Record<string, unknown>) =>
  stockDb.db.insert(auditLog).values({
    actor: c.get('user')?.address ?? 'admin',
    action: 'admin.stock_token.put',
    subject: subject.toLowerCase(),
    details,
  });

const enabled: MiddlewareHandler<Env> = async (_c, next) => {
  requireStocksEnabled();
  await next();
};

async function body<T>(c: Context<Env>, schema: z.ZodType<T>, what: string): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    throw new AppError('VALIDATION', `invalid ${what} request`, 400, parsed.error.flatten());
  return parsed.data;
}

/** Dev stub: a buy is done once its deposit into the stub depository on the app chain is mined. */
async function stubDeposited(requestId: string, tx: `0x${string}`, user: string) {
  const receipt = await chainDeps.getReceipt(tx);
  return receipt.status === 'success' && receiptHasStubDeposit(receipt, requestId, user, 0n);
}

export function stockRoutes(auth: StockAuth) {
  return (app: Hono<Env>) => {
    // Off: the list is empty and every stock action answers 409 STOCKS_DISABLED (the web reads the switch from /me).
    app.get('/v1/app/stocks', auth.session, async (c) =>
      c.json(stocksSettings.enabled ? await listEnabled() : []),
    );

    app.post('/v1/app/stocks/buy', auth.session, enabled, tradeLimit, async (c) => {
      const b = await body(c, PostStockBuyReq, 'buy');
      return c.json(await buy(chainQuoteDeps(getStock), { ...b, user: sessionAddress(c) }));
    });

    app.post('/v1/app/stocks/sell', auth.session, enabled, tradeLimit, async (c) => {
      const b = await body(c, PostStockSellReq, 'sell');
      return c.json(await sell(chainQuoteDeps(getStock), { ...b, user: sessionAddress(c) }));
    });

    app.post('/v1/app/stocks/return', auth.session, enabled, tradeLimit, async (c) => {
      const b = await body(c, PostStockReturnReq, 'send-back');
      return c.json(await sendBack(chainQuoteDeps(getStock), { ...b, user: sessionAddress(c) }));
    });

    app.get('/v1/app/stocks/requests/:requestId', auth.session, enabled, statusLimit, async (c) => {
      const tx = c.req.query('tx');
      const out = await requestStatus(c.req.param('requestId'), {
        user: sessionAddress(c),
        stubDeposited,
        ...(tx ? { tx } : {}),
      });
      c.header('cache-control', 'private, no-store');
      return c.json(out);
    });

    app.post('/v1/app/stocks/quote', auth.session, enabled, quoteLimit, async (c) => {
      const parsed = PostStocksQuoteReq.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success)
        throw new AppError('VALIDATION', 'invalid quote request', 400, parsed.error.flatten());
      const out = await quote(chainQuoteDeps(getStock), {
        token: parsed.data.token,
        amountInMicros: parsed.data.amountInMicros,
        slippageBps: parsed.data.slippageBps,
        user: sessionAddress(c),
      });
      return c.json(out);
    });

    app.get('/v1/admin/stock-tokens', auth.admin, async (c) => c.json(await listAll()));

    app.put('/v1/admin/stock-tokens', auth.admin, auth.fresh, async (c) => {
      const parsed = PutBody.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) throw new AppError('VALIDATION', 'invalid body', 400, parsed.error.flatten());
      const { address, enabled, poolFee } = parsed.data;
      const existing = await getStock(address);
      // A first pin must name its fee tier when the token has several pools: `liquidity()` is cheap to inflate
      // with a narrow position, so "deepest" can be an attacker's pool on an unused tier. This holds for a
      // disabled first pin too, since re-enabling keeps the pin.
      if (!poolFee && existing?.poolFee == null) {
        const pools = await poolsFor(address.toLowerCase() as Address).catch((err: unknown) => {
          // viem errors can carry the RPC URL (and its key): log them, never return them
          logger.warn({ err: String(err), token: address }, 'stocks: pool lookup failed');
          throw new AppError('UPSTREAM_UNAVAILABLE', 'stocks chain read failed');
        });
        if (pools.length > 1) {
          throw new AppError('VALIDATION', 'this token has several pools: name poolFee', 400, {
            pools: pools.map((p) => ({
              fee: p.fee,
              pool: p.pool,
              quoteMicros: p.quoteMicros.toString(),
              liquidity: p.liquidity.toString(),
            })),
          });
        }
      }
      const before = existing
        ? { enabled: existing.enabled, poolFee: existing.poolFee, poolAddress: existing.poolAddress }
        : null;
      const result = await upsertVerified(address, enabled, poolFee ? { poolFee } : {});
      if (!result.ok) {
        // A failed verification writes nothing, except that disabling a token still disables it: audit that.
        if (!enabled && existing?.enabled) {
          await auditStockPut(c, address, {
            before,
            after: { ...before, enabled: false },
            failed: result.reason,
          });
        }
        throw new AppError('VALIDATION', `verification failed: ${result.reason}`);
      }
      const { deepest, chosenLiquidity, ...body } = result;
      await auditStockPut(c, body.address, {
        before,
        after: { enabled, poolFee: body.poolFee, poolAddress: body.poolAddress },
      });
      return c.json(body);
    });
  };
}

export default stockRoutes({ session: requireSession, admin: requireAdmin, fresh: requireFreshAuth });
