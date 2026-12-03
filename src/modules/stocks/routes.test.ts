import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { auditLog, stockTokens } from '../../db/schema';
import { type Env, jsonError } from '../../lib/http';
import { closeRedis } from '../../lib/redis';
import { dbRef, settings } from '../auth/constants';
import authRoutes from '../auth/routes';
import { createTestSession } from '../auth/testing';
import meRoutes from '../me/routes';
import { stocksRead, stocksSettings } from './chain';
import stocksRoutes from './routes';
import { stockDb, upsertVerified } from './service';

const ORIGIN = 'http://localhost:7000';
const USER = '0x00000000000000000000000000000000000000b5';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const ID = `0x${'ab'.repeat(32)}`;
const ADMIN = '0x00000000000000000000000000000000000000ad';

let t: TestDb;
const app = new Hono<Env>();
app.onError(jsonError);
authRoutes(app);
meRoutes(app);
stocksRoutes(app);

beforeAll(async () => {
  t = await setupTestDb();
  dbRef.db = t.db;
  stockDb.db = t.db;
  settings.corsOrigins = [ORIGIN];
  settings.allowedDomains = ['localhost:7000'];
  settings.adminAddresses = [ADMIN];
});
afterAll(async () => {
  stocksSettings.enabled = true;
  settings.adminAddresses = [];
  await t.close();
  await closeRedis();
});
beforeEach(async () => {
  await t.reset();
  stocksSettings.enabled = true;
});

const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  app.request(path, {
    method,
    headers: { ...headers, origin: ORIGIN, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('STOCKS_ENABLED', () => {
  test('off: /me says so, the list is empty and every stock action answers 409 STOCKS_DISABLED', async () => {
    stocksSettings.enabled = false;
    const s = await createTestSession(USER);
    const me = (await (await call('GET', '/v1/app/me', s.headers)).json()) as { features: unknown };
    expect(me.features).toEqual({ stocks: false });
    const list = await call('GET', '/v1/app/stocks', s.headers);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([]);
    for (const [method, path, body] of [
      ['POST', '/v1/app/stocks/quote', { token: NVDA, amountInMicros: '1000000' }],
      ['POST', '/v1/app/stocks/buy', { token: NVDA, amountMicros: '5000000' }],
      ['POST', '/v1/app/stocks/sell', { token: NVDA, amount: '1000' }],
      ['POST', '/v1/app/stocks/return', {}],
      ['GET', `/v1/app/stocks/requests/${ID}`, undefined],
    ] as const) {
      const res = await call(method, path, s.headers, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('STOCKS_DISABLED');
    }
  });

  test('on: /me says so and the actions are reachable (an uncurated token is a 400, not a 409)', async () => {
    const s = await createTestSession(USER);
    const me = (await (await call('GET', '/v1/app/me', s.headers)).json()) as { features: unknown };
    expect(me.features).toEqual({ stocks: true });
    expect(await (await call('GET', '/v1/app/stocks', s.headers)).json()).toEqual([]);
    const buy = await call('POST', '/v1/app/stocks/buy', s.headers, { token: NVDA, amountMicros: '5000000' });
    expect(buy.status).toBe(400);
    const sell = await call('POST', '/v1/app/stocks/sell', s.headers, { token: NVDA, amount: '1000' });
    expect(sell.status).toBe(400);
    const bad = await call('GET', '/v1/app/stocks/requests/0x12', s.headers);
    expect(bad.status).toBe(400);
  });

  test('no session: 401 either way', async () => {
    stocksSettings.enabled = false;
    expect((await app.request('/v1/app/stocks')).status).toBe(401);
    expect((await app.request('/v1/app/stocks/requests/' + ID)).status).toBe(401);
  });
});

describe('POST /v1/app/stocks/quote rate limit (L-8)', () => {
  test('a user gets 429 once past the quote limit', async () => {
    // A fresh address per run: the window outlives the test, and Redis is not reset between runs.
    const s = await createTestSession(`0x${randomBytes(20).toString('hex')}`);
    const q = () =>
      call('POST', '/v1/app/stocks/quote', s.headers, { token: NVDA, amountInMicros: '1000000' });
    for (let i = 0; i < 120; i++) expect((await q()).status).toBe(400); // uncurated token: refused, but counted
    const res = await q();
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
  });
});

/** Audit finding M-2 (first pin on an inflatable pool) and L-10 (admin stock changes not in audit_log). */
describe('PUT /v1/admin/stock-tokens', () => {
  const TOKEN = '0x3333333333333333333333333333333333333333';
  const LEGIT = '0x1111111111111111111111111111111111111111';
  const EVIL = '0x2222222222222222222222222222222222222222';
  const QUOTE_1M = 1_000_000_000_000n;
  type Pool = { address: string; quote: bigint; liquidity: bigint };
  let pools: Record<number, Pool | undefined>;
  const fakeClient = {
    getCode: async () => '0x6000',
    readContract: async (a: { functionName: string; args?: unknown[]; address: string }) => {
      const all = Object.values(pools) as (Pool | undefined)[];
      switch (a.functionName) {
        case 'symbol':
          return 'NVDA';
        case 'name':
          return 'NVIDIA';
        case 'decimals':
          return 18;
        case 'getPool':
          return pools[a.args?.[2] as number]?.address ?? '0x0000000000000000000000000000000000000000';
        case 'balanceOf':
          return all.find((p) => p?.address === a.args?.[0])?.quote ?? 0n;
        case 'liquidity':
          return all.find((p) => p?.address === a.address)?.liquidity ?? 0n;
        default:
          throw new Error(a.functionName);
      }
    },
  };
  const realClient = stocksRead.client;
  beforeAll(() => {
    stocksRead.client = fakeClient as never;
  });
  afterAll(() => {
    stocksRead.client = realClient;
  });
  beforeEach(() => {
    // the real pool, and an attacker's pool on an unused tier whose liquidity() a narrow position inflated
    pools = {
      3000: { address: LEGIT, quote: QUOTE_1M, liquidity: 1000n },
      100: { address: EVIL, quote: QUOTE_1M / 20n, liquidity: 5000n },
    };
  });

  const put = async (body: unknown) =>
    call('PUT', '/v1/admin/stock-tokens', (await createTestSession(ADMIN)).headers, body);
  const stored = async () => (await t.db.select().from(stockTokens).where(eq(stockTokens.address, TOKEN)))[0];
  const audits = () => t.db.select().from(auditLog).where(eq(auditLog.action, 'admin.stock_token.put'));

  test('a first pin without poolFee on a token with several pools is refused, with the pools listed', async () => {
    for (const enabled of [true, false]) {
      const res = await put({ address: TOKEN, enabled });
      expect(res.status).toBe(400);
      const err = ((await res.json()) as { error: { code: string; details: { pools: unknown[] } } }).error;
      expect(err.code).toBe('VALIDATION');
      expect(err.details.pools).toEqual([
        { fee: 100, pool: EVIL, quoteMicros: (QUOTE_1M / 20n).toString(), liquidity: '5000' },
        { fee: 3000, pool: LEGIT, quoteMicros: QUOTE_1M.toString(), liquidity: '1000' },
      ]);
    }
    expect(await stored()).toBeUndefined();
    expect(await audits()).toEqual([]);
  });

  test('naming poolFee pins that tier and writes one audit row', async () => {
    const res = await put({ address: TOKEN, enabled: true, poolFee: 3000 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ address: TOKEN, poolFee: 3000, poolAddress: LEGIT });
    expect(await stored()).toMatchObject({ poolFee: 3000, poolAddress: LEGIT, enabled: true });
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: ADMIN, subject: TOKEN });
    expect(rows[0]?.details).toMatchObject({
      before: null,
      after: { enabled: true, poolFee: 3000, poolAddress: LEGIT },
    });
  });

  test('a single pool needs no poolFee, and a token already pinned keeps its pin without one', async () => {
    pools[100] = undefined;
    expect((await put({ address: TOKEN, enabled: true })).status).toBe(200);
    expect((await stored())?.poolAddress).toBe(LEGIT);

    pools[100] = { address: EVIL, quote: QUOTE_1M, liquidity: 5000n };
    const res = await put({ address: TOKEN, enabled: false });
    expect(res.status).toBe(200);
    expect(await stored()).toMatchObject({ poolFee: 3000, poolAddress: LEGIT, enabled: false });
    const rows = await audits();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => (r.details as { before: unknown }).before !== null)?.details).toMatchObject({
      before: { enabled: true, poolFee: 3000, poolAddress: LEGIT },
      after: { enabled: false, poolFee: 3000, poolAddress: LEGIT },
    });
  });

  test('a failed verification writes nothing and no audit row, unless it disabled the token', async () => {
    const res = await put({ address: TOKEN, enabled: true, poolFee: 500 });
    expect(res.status).toBe(400);
    expect(await stored()).toBeUndefined();
    expect(await audits()).toEqual([]);

    await upsertVerified(TOKEN, true, { poolFee: 3000 });
    pools[3000] = { address: LEGIT, quote: 1n, liquidity: 1000n }; // drained below the minimum
    const off = await put({ address: TOKEN, enabled: false });
    expect(off.status).toBe(400);
    expect((await stored())?.enabled).toBe(false);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.details).toMatchObject({ before: { enabled: true }, after: { enabled: false } });
  });
});
