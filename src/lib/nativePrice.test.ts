import { beforeEach, describe, expect, test } from 'bun:test';
import {
  decimalToMicros,
  divergenceBps,
  getNativeUsdMicros,
  NATIVE_PRICE_MAX_STALE_MS,
  nativePriceDeps,
  readHyperliquidMicros,
  readRelayMicros,
} from './nativePrice';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const relayBody = (usdcRaw: string) => ({ details: { currencyOut: { amount: usdcRaw } } });

type Answers = { hl?: unknown; relay?: unknown; hlFail?: boolean; relayFail?: boolean };
let answers: Answers;
let calls: { hl: number; relay: number };
let clock: number;
let mem: Map<string, string>;
let alerts: string[];

beforeEach(() => {
  answers = {};
  calls = { hl: 0, relay: 0 };
  clock = 1_000_000_000_000;
  mem = new Map();
  alerts = [];
  nativePriceDeps.now = () => clock;
  nativePriceDeps.store = {
    get: async (k) => mem.get(k) ?? null,
    set: async (k, v) => void mem.set(k, v),
  };
  nativePriceDeps.fetch = async () => {
    calls.hl++;
    if (answers.hlFail) throw new Error('down');
    return json(answers.hl);
  };
  nativePriceDeps.relayFetch = async () => {
    calls.relay++;
    if (answers.relayFail) throw new Error('down');
    return json(answers.relay);
  };
  nativePriceDeps.alert = async (key) => {
    alerts.push(key);
    return true;
  };
});

describe('parsing', () => {
  test('decimal strings become micros without float math', () => {
    expect(decimalToMicros('69.4123')).toBe(69_412_300n);
    expect(decimalToMicros('69')).toBe(69_000_000n);
    expect(decimalToMicros('0.5')).toBe(500_000n);
    expect(decimalToMicros('69.1234567')).toBe(69_123_456n);
    for (const bad of ['', 'abc', '-1', '1e3', null, 12, undefined]) expect(decimalToMicros(bad)).toBeNull();
  });
  test('hyperliquid: reads the HYPE key', async () => {
    answers.hl = { HYPE: '69.5', BTC: '90000' };
    expect(await readHyperliquidMicros()).toBe(69_500_000n);
  });
  test('hyperliquid: missing key, http error and garbage are null', async () => {
    answers.hl = { BTC: '1' };
    expect(await readHyperliquidMicros()).toBeNull();
    answers.hl = null;
    expect(await readHyperliquidMicros()).toBeNull();
    answers.hlFail = true;
    expect(await readHyperliquidMicros()).toBeNull();
  });
  test('relay: reads the USDC out amount of 1 token', async () => {
    answers.relay = relayBody('69400788');
    expect(await readRelayMicros()).toBe(69_400_788n);
  });
  test('relay: bad shapes are null', async () => {
    answers.relay = { details: {} };
    expect(await readRelayMicros()).toBeNull();
    answers.relay = relayBody('12.5');
    expect(await readRelayMicros()).toBeNull();
  });
});

describe('bounds', () => {
  test('answers outside $0.50 to $10,000 are ignored', async () => {
    answers.hl = { HYPE: '0.49' };
    expect(await readHyperliquidMicros()).toBeNull();
    answers.hl = { HYPE: '10000.01' };
    expect(await readHyperliquidMicros()).toBeNull();
    answers.hl = { HYPE: '0.5' };
    expect(await readHyperliquidMicros()).toBe(500_000n);
    answers.hl = { HYPE: '10000' };
    expect(await readHyperliquidMicros()).toBe(10_000_000_000n);
    answers.relay = relayBody('1');
    expect(await readRelayMicros()).toBeNull();
  });
});

describe('getNativeUsdMicros', () => {
  test('primary wins and is cached for 60 s', async () => {
    answers.hl = { HYPE: '69' };
    answers.relay = relayBody('68900000');
    expect(await getNativeUsdMicros()).toBe(69_000_000n);
    expect(alerts).toEqual([]);
    answers.hl = { HYPE: '70' };
    clock += 59_000;
    expect(await getNativeUsdMicros()).toBe(69_000_000n);
    expect(calls.hl).toBe(1);
    clock += 2_000;
    expect(await getNativeUsdMicros()).toBe(70_000_000n);
    expect(calls.hl).toBe(2);
  });

  test('falls back to relay when the primary fails', async () => {
    answers.hlFail = true;
    answers.relay = relayBody('68900000');
    expect(await getNativeUsdMicros()).toBe(68_900_000n);
  });

  test('both sources more than 5% apart: primary is used and an alert is raised', async () => {
    answers.hl = { HYPE: '69' };
    answers.relay = relayBody('60000000');
    expect(await getNativeUsdMicros()).toBe(69_000_000n);
    expect(alerts).toEqual(['oracle:native-price-divergence']);
    expect(divergenceBps(69_000_000n, 60_000_000n)).toBeGreaterThan(500n);
    expect(divergenceBps(69_000_000n, 66_000_000n)).toBeLessThan(500n);
  });

  test('keeps the last good value for 10 min, then reports unknown', async () => {
    answers.hl = { HYPE: '69' };
    expect(await getNativeUsdMicros()).toBe(69_000_000n);
    answers.hlFail = true;
    answers.relayFail = true;
    clock += 5 * 60_000;
    expect(await getNativeUsdMicros()).toBe(69_000_000n);
    clock += NATIVE_PRICE_MAX_STALE_MS;
    await expect(getNativeUsdMicros()).rejects.toThrow('native price unavailable');
  });

  test('unknown from the start when nothing answers', async () => {
    answers.hlFail = true;
    answers.relayFail = true;
    await expect(getNativeUsdMicros()).rejects.toThrow();
  });
});
