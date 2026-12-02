// Real Relay quotes (read-only, nothing is signed or sent) for a $5 NVDA buy and the sell leg back, priced on the
// stocks chain's public RPC (or STOCKS_RPC_URLS):  bun run test:int -- src/modules/stocks/trade.int.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { QUOTE_TOKEN, STOCKS_CHAIN_ID, STOCKS_RPC_URL } from '@spindle/shared/stocksChain';
import { decodeFunctionData } from 'viem';
import { config } from '../../config';
import { cardSettings } from '../cards/settings';
import type { QuoteParams } from '../relay/client';
import { stocksChainReachable } from './fork.testkit';
import { chainQuoteDeps, type StockRow } from './quote';
import { depositoryAbi } from './relaySafety';
import { NVDA_ADDRESS } from './service';
import { buy, sendBack, stockRelay } from './trade';
import { verifyStockToken } from './verify';

const reachable = await stocksChainReachable(config.STOCKS_RPC_URLS[0] ?? STOCKS_RPC_URL);
const relayUp = await fetch(`${cardSettings.relayApiUrl}/chains`, { signal: AbortSignal.timeout(5000) })
  .then((r) => r.ok)
  .catch(() => false);
const healthy = reachable && relayUp;
if (!healthy) console.warn(`[skip] ${import.meta.file}: stocks chain RPC or Relay API not reachable`);

// A fresh throwaway address (Relay refuses well-known test keys such as anvil's first account).
const USER = '0x5c0f3a8e2d7b9c1e4f6a8b0d2c4e6f8a1b3d5e7f';
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';

let row: StockRow;
const sent: QuoteParams[] = [];
const realQuote = stockRelay.quote;
const realMode = cardSettings.relayMode;
const realOrigin = { chain: cardSettings.originChainId, usdc: cardSettings.usdcAddress };

beforeAll(async () => {
  if (!healthy) return;
  cardSettings.relayMode = 'live';
  cardSettings.originChainId = 99901;
  cardSettings.usdcAddress = USDC;
  stockRelay.quote = async (p) => {
    sent.push(p);
    return realQuote(p);
  };
  const v = await verifyStockToken(NVDA_ADDRESS, { fee: 500 });
  if (!v.ok) throw new Error(v.reason);
  row = { ...v, address: v.address, enabled: true };
}, 30_000);

afterAll(() => {
  stockRelay.quote = realQuote;
  cardSettings.relayMode = realMode;
  cardSettings.originChainId = realOrigin.chain;
  cardSettings.usdcAddress = realOrigin.usdc;
});

const deps = () => chainQuoteDeps(async (a) => (a === row.address ? row : undefined));

describe.skipIf(!healthy)('stocks through the live Relay API', () => {
  test('$5 of NVDA: one Relay request with our two calls, served as approve + deposit on the app chain', async () => {
    const out = await buy(deps(), { token: NVDA_ADDRESS, amountMicros: '5000000', user: USER });
    const p = sent.at(-1);
    expect(p?.txs).toHaveLength(2);
    expect(p?.topupGas).toBe(true); // a fresh address holds no gas on the stocks chain
    expect(out.steps.map((s) => s.id)).toEqual(['approve', 'deposit']);
    for (const s of out.steps) for (const i of s.items) expect(i.chainId).toBe(99901);
    expect(out.steps[0]?.items[0]?.to).toBe(USDC);
    const dep = out.steps[1]?.items[0];
    expect(dep?.to).toBe(DEPOSITORY);
    const d = decodeFunctionData({ abi: depositoryAbi, data: dep?.data as `0x${string}` });
    expect(String(d.args[0]).toLowerCase()).toBe(USER);
    expect(d.args[2]).toBe(BigInt(out.payMicros));
    expect(BigInt(out.payMicros)).toBeGreaterThan(5_000_000n);
    expect(BigInt(out.payMicros)).toBeLessThan(8_000_000n); // $5 + fee + about $2 of gas
    expect(BigInt(out.minOut)).toBeGreaterThan(0n);
    expect(out.gasTopup).not.toBeNull();
    console.info('buy quote', {
      payMicros: out.payMicros,
      relayFeeUsd: out.relayFeeUsd,
      gasTopup: out.gasTopup,
      amountOut: out.amountOut,
      minOut: out.minOut,
      timeEstimateSec: out.timeEstimateSec,
    });
  }, 30_000);

  test('sell leg: 5 pool tokens back to app-chain USDC, approve + deposit on the stocks chain', async () => {
    const d = deps();
    const out = await sendBack(
      { ...d, balances: async () => ({ native: 10n ** 15n, token: 5_000_000n }) },
      { user: USER },
    );
    const p = sent.at(-1);
    expect(p?.originChainId).toBe(STOCKS_CHAIN_ID);
    expect(p?.originCurrency).toBe(QUOTE_TOKEN.address);
    expect(out.steps.map((s) => s.id)).toEqual(['approve', 'deposit']);
    for (const s of out.steps) for (const i of s.items) expect(i.chainId).toBe(STOCKS_CHAIN_ID);
    expect(out.steps[0]?.items[0]?.to).toBe(QUOTE_TOKEN.address);
    expect(out.steps[1]?.items[0]?.to).toBe(DEPOSITORY);
    expect(BigInt(out.minReceiveMicros)).toBeGreaterThan(4_500_000n);
    console.info('sell-leg quote', {
      receiveMicros: out.receiveMicros,
      minReceiveMicros: out.minReceiveMicros,
      relayFeeUsd: out.relayFeeUsd,
    });
  }, 30_000);
});
