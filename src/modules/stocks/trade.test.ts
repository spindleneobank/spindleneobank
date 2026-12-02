import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { erc20Abi } from '@spindle/shared/abi';
import { QUOTE_TOKEN, STOCKS_CHAIN_ID, STOCKS_UNISWAP } from '@spindle/shared/stocksChain';
import { decodeFunctionData, encodeFunctionData } from 'viem';
import { cardSettings } from '../cards/settings';
import type { QuoteParams, RelayQuote } from '../relay/client';
import { RelayQuoteResponse } from '../relay/client';
import { orderIdOf } from '../relay/order-id';
import { stubAbi } from '../relay/stub';
import { swapRouter02Abi } from './abi';
import { stocksSettings } from './chain';
import buyV2 from './fixtures/relay-buy-v2.json';
import buyV3 from './fixtures/relay-buy-v3-topup.json';
import sellV3 from './fixtures/relay-sell-v3.json';
import { Q96, type QuoteDeps, type StockRow } from './quote';
import {
  assertStockOrderIsSafe,
  depositoryAbi,
  type ExpectedRelayOrder,
  encodeOrderCall,
} from './relaySafety';
import { APP_RELAY_SLUG, buy, buyCalls, requestStatus, sell, sendBack, stockRelay } from './trade';

// The live quotes in fixtures/ were requested on 2026-12-01 for this throwaway address: 5 USDG of NVDA (fee 500,
// amountOutMinimum 1) from app-chain USDC, and 5 USDG back to app-chain USDC.
const USER = '0x7a3b2c9d8e1f4a5b6c7d8e9f0a1b2c3d4e5f6a7b';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const POOL = '0xd4eb21209c4d6093f80b5b84f5c45cc093ea14a3';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
const QT = QUOTE_TOKEN.address;
const ROUTER = STOCKS_UNISWAP.SWAP_ROUTER_02;
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const ALLOWED = cardSettings.relayAllowedTargets;
const NOW = Date.UTC(2026, 11, 1, 12);
/** The solver every live quote named (the RELAY_SOLVERS default). */
const SOLVER = '0xf70da97812cb96acdf810712aa562db8dfa3dbef';

const parse = (raw: unknown) => RelayQuoteResponse.parse(structuredClone(raw)) as RelayQuote;
const fixtureCalls = () => buyCalls({ token: NVDA, fee: 500, user: USER, amount: 5_000_000n, minOut: 1n });

const app = { chainId: 99901, slug: APP_RELAY_SLUG, token: USDC };
const stocks = { chainId: STOCKS_CHAIN_ID, slug: 'robinhood', token: QT };
const buyExpect = (over: Partial<ExpectedRelayOrder> = {}): ExpectedRelayOrder => ({
  kind: 'buy',
  user: USER,
  origin: app,
  destination: stocks,
  amount: 5_000_000n,
  calls: fixtureCalls(),
  topupGas: true,
  allowedTargets: ALLOWED,
  solvers: [SOLVER],
  solverChains: ['base'],
  now: NOW,
  ...over,
});
const sellExpect = (over: Partial<ExpectedRelayOrder> = {}): ExpectedRelayOrder => ({
  kind: 'sell',
  user: USER,
  origin: stocks,
  destination: app,
  amount: 5_000_000n,
  calls: [],
  topupGas: false,
  allowedTargets: ALLOWED,
  solvers: [SOLVER],
  solverChains: ['base'],
  now: NOW,
  ...over,
});

type Mutable = RelayQuote & {
  protocol: { v2: { orderId: string; orderData: Parameters<typeof orderIdOf>[0] } };
};
/**
 * An attacker who controls the Relay response can keep it internally consistent: recompute the order id and put it
 * in the deposit. The checks must still catch what they changed.
 */
function rehash(q: RelayQuote): RelayQuote {
  const m = q as Mutable;
  const id = orderIdOf(m.protocol.v2.orderData);
  m.protocol.v2.orderId = id;
  for (const s of m.steps)
    for (const i of s.items) {
      if (i.data.to.toLowerCase() !== DEPOSITORY) continue;
      const d = decodeFunctionData({ abi: depositoryAbi, data: i.data.data as `0x${string}` });
      const [depositor, token, amount] = d.args as readonly [`0x${string}`, `0x${string}`, bigint, string];
      i.data.data = encodeFunctionData({
        abi: depositoryAbi,
        functionName: 'depositErc20',
        args: [depositor, token, amount, id],
      });
    }
  return q;
}
const encodeCall = (c: { to: string; data: string; value: string }) => encodeOrderCall(c);
const refused = (q: RelayQuote, x: ExpectedRelayOrder) => {
  try {
    assertStockOrderIsSafe(q, x);
    return null;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe('buy calls', () => {
  test('approve the router for exactly the amount, then buy for the user with the floor', () => {
    const [approve, swap] = buyCalls({ token: NVDA, fee: 500, user: USER, amount: 7_000_000n, minOut: 123n });
    expect(approve?.to).toBe(QT);
    expect(approve?.value).toBe('0');
    const a = decodeFunctionData({ abi: erc20Abi, data: approve?.data as `0x${string}` });
    expect(a.functionName).toBe('approve');
    expect(a.args).toEqual([expect.stringMatching(new RegExp(ROUTER, 'i')), 7_000_000n]);
    expect(swap?.to).toBe(ROUTER);
    const s = decodeFunctionData({ abi: swapRouter02Abi, data: swap?.data as `0x${string}` });
    expect(s.functionName).toBe('exactInputSingle');
    const p = (s.args as readonly unknown[])[0] as Record<string, unknown>;
    expect(String(p.tokenIn).toLowerCase()).toBe(QT);
    expect(String(p.tokenOut).toLowerCase()).toBe(NVDA);
    expect(String(p.recipient).toLowerCase()).toBe(USER);
    expect(p.fee).toBe(500);
    expect(p.amountIn).toBe(7_000_000n);
    expect(p.amountOutMinimum).toBe(123n);
    expect(p.sqrtPriceLimitX96).toBe(0n);
  });

  test('the calls we build are byte-identical to the ones in the live order data', () => {
    const calls = (buyV3 as unknown as Mutable).protocol.v2.orderData.output.calls;
    expect(calls).toEqual(fixtureCalls().map(encodeCall));
  });
});

describe('assertStockOrderIsSafe on live quotes', () => {
  test('buy with gas top-up (v3), buy without (v2) and the sell leg (v3) pass', () => {
    expect(refused(parse(buyV3), buyExpect())).toBeNull();
    expect(refused(parse(buyV2), buyExpect({ topupGas: false }))).toBeNull();
    expect(refused(parse(sellV3), sellExpect())).toBeNull();
  });

  test('a changed destination call is refused even with a matching order id', () => {
    const q = parse(buyV3) as Mutable;
    const evil = buyCalls({ token: NVDA, fee: 500, user: DEPOSITORY, amount: 5_000_000n, minOut: 1n });
    q.protocol.v2.orderData.output.calls = evil.map(encodeCall);
    expect(refused(q, buyExpect())).toBe('UPSTREAM_UNAVAILABLE'); // order id no longer matches
    expect(refused(rehash(q), buyExpect())).toBe('UPSTREAM_UNAVAILABLE'); // calls differ from the request
  });

  test('an extra call, a dropped call or a different floor is refused', () => {
    const extra = parse(buyV3) as Mutable;
    extra.protocol.v2.orderData.output.calls.push(encodeCall(fixtureCalls()[0] as never));
    expect(refused(rehash(extra), buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const dropped = parse(buyV3) as Mutable;
    dropped.protocol.v2.orderData.output.calls.pop();
    expect(refused(rehash(dropped), buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const floor = buyCalls({ token: NVDA, fee: 500, user: USER, amount: 5_000_000n, minOut: 2n });
    expect(refused(parse(buyV3), buyExpect({ calls: floor }))).toBe('UPSTREAM_UNAVAILABLE');
  });

  test('a deposit for someone else, another order or another amount is refused', () => {
    const q = parse(buyV3);
    const dep = q.steps.find((s) => s.id === 'deposit')?.items[0];
    if (!dep) throw new Error('no deposit');
    const d = decodeFunctionData({ abi: depositoryAbi, data: dep.data.data as `0x${string}` });
    const [, token, amount, id] = d.args as readonly [string, `0x${string}`, bigint, `0x${string}`];
    const encode = (args: readonly [`0x${string}`, `0x${string}`, bigint, `0x${string}`]) =>
      encodeFunctionData({ abi: depositoryAbi, functionName: 'depositErc20', args });
    for (const args of [
      [DEPOSITORY, token, amount, id],
      [USER, token, amount, `0x${'11'.repeat(32)}`],
      [USER, token, amount + 1n, id],
      [USER, QT, amount, id],
    ] as const) {
      const t = parse(buyV3);
      const item = t.steps.find((s) => s.id === 'deposit')?.items[0];
      if (item) item.data.data = encode(args as never);
      expect(refused(t, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    }
  });

  test('approve for an unknown spender or above the input, native value and wrong chain are refused', () => {
    const spender = parse(buyV3);
    const ap = spender.steps[0]?.items[0];
    if (!ap) throw new Error('no approve');
    ap.data.data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [USER, 1n] });
    expect(refused(spender, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const big = parse(buyV3);
    const ap2 = big.steps[0]?.items[0];
    if (ap2)
      ap2.data.data = encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [DEPOSITORY, 10n ** 30n],
      });
    expect(refused(big, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const value = parse(buyV3);
    const v = value.steps[1]?.items[0];
    if (v) v.data.value = '1';
    expect(refused(value, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const chain = parse(buyV3);
    const c = chain.steps[1]?.items[0];
    if (c) c.data.chainId = STOCKS_CHAIN_ID;
    expect(refused(chain, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
  });

  test('a gas top-up nobody asked for, or a higher price than the bound, is refused', () => {
    expect(refused(parse(buyV3), buyExpect({ topupGas: false }))).toBe('UPSTREAM_UNAVAILABLE');
    const pricey = parse(buyV2) as Mutable;
    const more = '6000000';
    pricey.details.currencyIn.amount = more;
    const input = pricey.protocol.v2.orderData.inputs[0];
    if (input) input.payment.amount = more;
    for (const s of pricey.steps)
      for (const i of s.items) {
        if (i.data.to.toLowerCase() !== DEPOSITORY) continue;
        const d = decodeFunctionData({ abi: depositoryAbi, data: i.data.data as `0x${string}` });
        const [dep, tok, , id] = d.args as readonly [`0x${string}`, `0x${string}`, bigint, `0x${string}`];
        i.data.data = encodeFunctionData({
          abi: depositoryAbi,
          functionName: 'depositErc20',
          args: [dep, tok, BigInt(more), id],
        });
      }
    expect(refused(rehash(pricey), buyExpect({ topupGas: false }))).toBe('UPSTREAM_UNAVAILABLE');
  });

  test('refunds or payouts to someone else, app fees and expired orders are refused', () => {
    const refund = parse(buyV3) as Mutable;
    const r = refund.protocol.v2.orderData.inputs[0]?.refunds[0];
    if (r) r.recipient = DEPOSITORY;
    expect(refused(rehash(refund), buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const payout = parse(sellV3) as Mutable;
    const p = payout.protocol.v2.orderData.output.payments[0];
    if (p) p.recipient = DEPOSITORY;
    expect(refused(rehash(payout), sellExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const fee = parse(sellV3) as Mutable;
    fee.protocol.v2.orderData.fees.push({
      recipientChainId: 'robinhood',
      recipient: DEPOSITORY,
      currencyChainId: 'robinhood',
      currency: QT,
      amount: '1',
    });
    expect(refused(rehash(fee), sellExpect())).toBe('UPSTREAM_UNAVAILABLE');
    expect(refused(parse(sellV3), sellExpect({ now: Date.UTC(2027, 0, 1) }))).toBe('UPSTREAM_UNAVAILABLE');
  });

  test('a sell whose guaranteed output is far below what is sent is refused', () => {
    const q = parse(sellV3) as Mutable;
    const p = q.protocol.v2.orderData.output.payments[0];
    if (p) p.minimumAmount = '4000000';
    expect(refused(rehash(q), sellExpect())).toBe('UPSTREAM_UNAVAILABLE');
    expect(refused(parse(sellV3), sellExpect({ amount: 4_000_000n }))).toBe('UPSTREAM_UNAVAILABLE');
  });

  test('a quote without order data is refused', () => {
    const q = parse(buyV3) as unknown as Record<string, unknown>;
    delete q.protocol;
    expect(refused(q as unknown as RelayQuote, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
  });
});

describe('assertStockOrderIsSafe on tampered but re-hashed orders', () => {
  type Order = Mutable['protocol']['v2']['orderData'];
  const tamper = (raw: unknown, edit: (o: Order) => void) => {
    const q = parse(raw) as Mutable;
    edit(q.protocol.v2.orderData);
    return rehash(q);
  };

  test('refunds: none, only on the destination chain, a far deadline or a minimum above the input are refused', () => {
    expect(
      refused(
        tamper(buyV3, (o) => (o.inputs[0] as Order['inputs'][0]).refunds.splice(0)),
        buyExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(buyV3, (o) => (o.inputs[0] as Order['inputs'][0]).refunds.splice(0, 1)),
        buyExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(sellV3, (o) => (o.inputs[0] as Order['inputs'][0]).refunds.splice(0, 1)),
        sellExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    const far = Math.floor(NOW / 1000) + 30 * 24 * 3600;
    expect(
      refused(
        tamper(buyV3, (o) => {
          for (const r of o.inputs[0]?.refunds ?? []) r.deadline = far;
        }),
        buyExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(buyV3, (o) => {
          const r = o.inputs[0]?.refunds[0];
          if (r) r.minimumAmount = '99999999';
        }),
        buyExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    // dropping only the destination-chain refund keeps the origin one: still fine
    expect(
      refused(
        tamper(buyV3, (o) => (o.inputs[0] as Order['inputs'][0]).refunds.splice(1, 1)),
        buyExpect(),
      ),
    ).toBeNull();
  });

  test('solver: unknown when the allowlist is set, accepted when it is empty; solver chain pinned', () => {
    const foreign = tamper(buyV3, (o) => {
      o.solver = DEPOSITORY;
    });
    expect(refused(foreign, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    expect(refused(foreign, buyExpect({ solvers: [] }))).toBeNull(); // the escape hatch after a rotation
    expect(refused(foreign, buyExpect({ solvers: [DEPOSITORY, SOLVER] }))).toBeNull();
    const chain = tamper(sellV3, (o) => {
      o.solverChainId = 'ethereum';
    });
    expect(refused(chain, sellExpect())).toBe('UPSTREAM_UNAVAILABLE');
    expect(refused(chain, sellExpect({ solverChains: [] }))).toBeNull();
  });

  test('extra data other than an allowed router (or empty), an expected output below the minimum, another version', () => {
    const word = (a: string) => `0x${'0'.repeat(24)}${a.slice(2)}`;
    expect(
      refused(
        tamper(buyV3, (o) => {
          o.output.extraData = word(USER);
        }),
        buyExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(buyV3, (o) => {
          const r = o.inputs[0]?.refunds[0];
          if (r) r.extraData = '0x1234';
        }),
        buyExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(buyV3, (o) => {
          o.output.extraData = '0x';
        }),
        buyExpect(),
      ),
    ).toBeNull();
    expect(
      refused(
        tamper(sellV3, (o) => {
          const p = o.output.payments[0];
          if (p) p.expectedAmount = String(BigInt(p.minimumAmount) - 1n);
        }),
        sellExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(sellV3, (o) => {
          o.version = 'v2';
        }),
        sellExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
    expect(
      refused(
        tamper(sellV3, (o) => {
          const i = o.inputs[0];
          if (i) i.payment.weight = '0';
        }),
        sellExpect(),
      ),
    ).toBe('UPSTREAM_UNAVAILABLE');
  });

  test('a gas top-up above the USD cap is refused even when asked for', () => {
    const q = parse(buyV3) as Mutable & { details: { currencyGasTopup: { amountUsd: string } } };
    q.details.currencyGasTopup.amountUsd = '3.50';
    expect(refused(q, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
    const missing = parse(buyV3) as Mutable & { details: { currencyGasTopup: { amountUsd?: string } } };
    delete missing.details.currencyGasTopup.amountUsd;
    expect(refused(missing, buyExpect())).toBe('UPSTREAM_UNAVAILABLE');
  });
});

// ------------------------------------------------------------- buy / sell / send back with fake reads

const row: StockRow = {
  address: NVDA,
  symbol: 'NVDA',
  name: 'NVIDIA',
  decimals: 18,
  poolFee: 500,
  poolAddress: POOL,
  enabled: true,
};
function deps(over: Partial<QuoteDeps> = {}): QuoteDeps {
  return {
    getStock: async (a) => (a === NVDA ? row : undefined),
    // 1 quote token (1e6) = 0.005 NVDA (5e15), minus 1%
    quoteExactIn: async ({ tokenIn, amountIn }) =>
      tokenIn === QT ? (amountIn * 5n * 10n ** 9n * 99n) / 100n : (amountIn * 99n) / (5n * 10n ** 9n * 100n),
    readPool: async () => ({ sqrtPriceX96: Q96, tick: 0, token0: QT as `0x${string}` }),
    twapTick: async () => 0,
    allowance: async () => 0n,
    balances: async () => ({ native: 0n, token: 10n ** 18n }),
    now: () => NOW,
    ...over,
  };
}

/** Answers like Relay would for the request: the live fixture with the request's calls, re-hashed. */
function fakeRelay(captured: QuoteParams[]) {
  return async (p: QuoteParams) => {
    captured.push(p);
    const base = parse(p.originChainId === STOCKS_CHAIN_ID ? sellV3 : p.topupGas ? buyV3 : buyV2) as Mutable;
    base.protocol.v2.orderData.output.calls = (p.txs ?? []).map(encodeCall);
    const deadline = Math.floor(Date.now() / 1000) + 600;
    base.protocol.v2.orderData.output.deadline = deadline;
    for (const r of base.protocol.v2.orderData.inputs[0]?.refunds ?? []) r.deadline = deadline;
    return { quote: rehash(base), endpoint: 'v3' as const };
  };
}

describe('buy / sell / send back', () => {
  const realQuote = stockRelay.quote;
  const realTrack = stockRelay.track;
  const realMode = cardSettings.relayMode;
  const realStub = cardSettings.relayStubAddress;
  let captured: QuoteParams[];
  beforeEach(() => {
    captured = [];
    stockRelay.quote = fakeRelay(captured);
    cardSettings.relayMode = 'live';
  });
  afterEach(() => {
    stockRelay.quote = realQuote;
    stockRelay.track = realTrack;
    cardSettings.relayMode = realMode;
    cardSettings.relayStubAddress = realStub;
  });

  test('buy asks Relay for exact output with our two calls, a refund address and a top-up when gas is low', async () => {
    const out = await buy(deps(), { token: NVDA, amountMicros: '5000000', user: USER });
    const p = captured[0];
    expect(p?.originChainId).toBe(cardSettings.originChainId);
    expect(p?.originCurrency).toBe(cardSettings.usdcAddress.toLowerCase());
    expect(p?.destinationChainId).toBe(STOCKS_CHAIN_ID);
    expect(p?.destinationCurrency).toBe(QT);
    expect(p?.tradeType).toBe('EXACT_OUTPUT');
    expect(p?.amount).toBe('5000000');
    expect(p?.refundTo).toBe(USER);
    expect(p?.recipient).toBe(USER);
    expect(p?.topupGas).toBe(true);
    expect(p?.includeProtocolData).toBe(true);
    const minOut = (5_000_000n * 5n * 10n ** 9n * 99n * 9_950n) / 100n / 10_000n;
    expect(p?.txs).toEqual(buyCalls({ token: NVDA, fee: 500, user: USER, amount: 5_000_000n, minOut }));
    expect(out.minOut).toBe(minOut.toString());
    expect(out.steps.map((s) => s.id)).toEqual(['approve', 'deposit']);
    expect(out.steps.every((s) => s.items.every((i) => i.chainId === 99901))).toBe(true);
    expect(out.gasTopup?.nativeWei).toBe('1173316808589708');
    expect(Number(out.relayFeeUsd)).toBeLessThan(0.2); // the top-up is reported apart from Relay's fee
    expect(BigInt(out.payMicros)).toBeGreaterThan(5_000_000n);
  });

  test('no top-up when the user already holds gas on the stocks chain', async () => {
    const out = await buy(deps({ balances: async () => ({ native: 10n ** 16n, token: 0n }) }), {
      token: NVDA,
      amountMicros: '5000000',
      user: USER,
    });
    expect(captured[0]?.topupGas).toBe(false);
    expect(out.gasTopup).toBeNull();
  });

  test('buy refuses tiny amounts, unknown tokens and a price far from its average', async () => {
    const small = await buy(deps(), { token: NVDA, amountMicros: '999999', user: USER }).catch((e) => e);
    expect(small.status).toBe(400);
    const unknown = await buy(deps(), { token: QT, amountMicros: '5000000', user: USER }).catch((e) => e);
    expect(unknown.status).toBe(400);
    const moved = await buy(deps({ twapTick: async () => 600 }), {
      token: NVDA,
      amountMicros: '5000000',
      user: USER,
    }).catch((e) => e);
    expect(moved.code).toBe('INSUFFICIENT_LIQUIDITY');
    expect(captured).toHaveLength(0);
  });

  test('stub mode answers without Relay, paying into the dev stub on the app chain', async () => {
    cardSettings.relayMode = 'stub';
    cardSettings.relayStubAddress = '0x00000000000000000000000000000000000057ab';
    const out = await buy(deps(), { token: NVDA, amountMicros: '5000000', user: USER });
    expect(captured).toHaveLength(0);
    expect(out.steps.map((s) => s.id)).toEqual(['approve', 'deposit']);
    const dep = out.steps[1]?.items[0];
    expect(dep?.to).toBe('0x00000000000000000000000000000000000057ab');
    expect(dep?.chainId).toBe(cardSettings.appChainId);
    const d = decodeFunctionData({ abi: stubAbi, data: dep?.data as `0x${string}` });
    expect(String(d.args?.[0])).toBe(out.requestId);
    expect(d.args?.[2]).toBe(BigInt(out.payMicros));
  });

  test('sell: approve only when short, then a deadline-bound swap into the pool token for the user', async () => {
    const out = await sell(deps(), { token: NVDA, amount: '1000000000000000000', user: USER });
    expect(out.chainId).toBe(STOCKS_CHAIN_ID);
    expect(out.steps.map((s) => s.id)).toEqual(['approve', 'swap']);
    expect(out.needsGas).toBe(true);
    const swap = out.steps[1]?.items[0];
    expect(swap?.to).toBe(ROUTER);
    expect(swap?.chainId).toBe(STOCKS_CHAIN_ID);
    const m = decodeFunctionData({ abi: swapRouter02Abi, data: swap?.data as `0x${string}` });
    expect(m.functionName).toBe('multicall');
    const [deadline, inner] = m.args as readonly [bigint, readonly `0x${string}`[]];
    expect(deadline).toBe(BigInt(Math.floor(NOW / 1000) + 300));
    const e = decodeFunctionData({ abi: swapRouter02Abi, data: inner[0] as `0x${string}` });
    const p = (e.args as readonly unknown[])[0] as Record<string, unknown>;
    expect(String(p.tokenIn).toLowerCase()).toBe(NVDA);
    expect(String(p.tokenOut).toLowerCase()).toBe(QT);
    expect(String(p.recipient).toLowerCase()).toBe(USER);
    expect(String(p.amountOutMinimum)).toBe(out.minOutMicros);

    const approved = await sell(
      deps({
        allowance: async () => 10n ** 30n,
        balances: async () => ({ native: 10n ** 16n, token: 10n ** 18n }),
      }),
      { token: NVDA, amount: '1000000000000000000', user: USER },
    );
    expect(approved.steps.map((s) => s.id)).toEqual(['swap']);
    expect(approved.needsGas).toBe(false);
    const short = await sell(deps({ balances: async () => ({ native: 0n, token: 1n }) }), {
      token: NVDA,
      amount: '1000000000000000000',
      user: USER,
    }).catch((err) => err);
    expect(short.status).toBe(400);
  });

  test('send back: the whole pool-token balance by default, as exact input to app-chain USDC', async () => {
    const out = await sendBack(deps({ balances: async () => ({ native: 10n ** 15n, token: 5_000_000n }) }), {
      user: USER,
    });
    const p = captured[0];
    expect(p?.originChainId).toBe(STOCKS_CHAIN_ID);
    expect(p?.originCurrency).toBe(QT);
    expect(p?.destinationChainId).toBe(cardSettings.originChainId);
    expect(p?.tradeType).toBe('EXACT_INPUT');
    expect(p?.amount).toBe('5000000');
    expect(p?.txs).toBeUndefined();
    expect(out.steps.every((s) => s.items.every((i) => i.chainId === STOCKS_CHAIN_ID))).toBe(true);
    expect(out.minReceiveMicros).toBe('4876189');
    const tiny = await sendBack(deps({ balances: async () => ({ native: 0n, token: 999_999n }) }), {
      user: USER,
    }).catch((e) => e);
    expect(tiny.status).toBe(400);
    const more = await sendBack(deps({ balances: async () => ({ native: 0n, token: 5_000_000n }) }), {
      user: USER,
      amountMicros: '6000000',
    }).catch((e) => e);
    expect(more.status).toBe(400);
  });

  test('status passes Relay tracking through; stub mode is done once the stub deposit is mined', async () => {
    const id = `0x${'ab'.repeat(32)}`;
    stockRelay.track = async () => ({
      state: 'success',
      final: true,
      inTxHashes: ['0x01'],
      txHashes: ['0x02'],
      originChainId: 99901,
      destinationChainId: STOCKS_CHAIN_ID,
    });
    const live = await requestStatus(id, { user: USER, stubDeposited: async () => false });
    expect(live).toEqual({
      state: 'success',
      final: true,
      inTxHashes: ['0x01'],
      txHashes: ['0x02'],
      originChainId: 99901,
      destinationChainId: STOCKS_CHAIN_ID,
    });
    cardSettings.relayMode = 'stub';
    const tx = `0x${'cd'.repeat(32)}`;
    expect((await requestStatus(id, { user: USER, stubDeposited: async () => false, tx })).state).toBe(
      'waiting',
    );
    expect((await requestStatus(id, { user: USER, stubDeposited: async () => true, tx })).state).toBe(
      'success',
    );
    expect(
      (await requestStatus('0x12', { user: USER, stubDeposited: async () => true }).catch((e) => e)).status,
    ).toBe(400);
  });

  test('the stocks switch off answers 409 STOCKS_DISABLED', async () => {
    const { requireStocksEnabled } = await import('./chain');
    stocksSettings.enabled = false;
    try {
      expect(() => requireStocksEnabled()).toThrow(
        expect.objectContaining({ code: 'STOCKS_DISABLED', status: 409 }),
      );
    } finally {
      stocksSettings.enabled = true;
    }
  });
});
