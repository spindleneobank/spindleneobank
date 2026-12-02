import { beforeEach, describe, expect, test } from 'bun:test';
import gas from '../../../contracts/gas/settle-gas.json';
import {
  currentSurchargeMicros,
  gasPerItem,
  refreshSurcharge,
  resetSurchargeMemo,
  SURCHARGE_KV_KEY,
  type SurchargeDeps,
  surchargeFormula,
  X402_EXPECTED_BATCH_SIZE,
  X402_GAS_BASE,
  X402_GAS_PER_ITEM,
  X402_GAS_PER_ITEM_EFFECTIVE,
} from './surcharge';
import { memKv } from './testing';

const GWEI = 10n ** 9n;
const deps = (over: Partial<SurchargeDeps> = {}): SurchargeDeps => ({
  kv: memKv(),
  now: () => new Date('2026-10-23T12:00:00Z'),
  nativeUsdMicros: async () => 69n * 1_000_000n, // HYPE at $69
  gasPriceWei: async () => GWEI / 2n, // 0.5 gwei, the Elysium floor
  estimateBatchGas: async (n) => 100_000n + BigInt(n) * 40_000n,
  minMicros: 5000n,
  ...over,
});

beforeEach(() => resetSurchargeMemo());

describe('surchargeFormula', () => {
  test('measured gas per item comes from the C3 file', () => {
    expect(X402_GAS_PER_ITEM).toBe(BigInt(gas.perItem));
    expect(X402_GAS_PER_ITEM).toBeGreaterThan(50_000n);
  });

  test('amortises the batch base over 5 items', () => {
    expect(X402_GAS_PER_ITEM_EFFECTIVE).toBe(X402_GAS_PER_ITEM + X402_GAS_BASE / 5n);
  });

  test('is the minimum when gas is cheap', () => {
    // 2 x 50806 x 0.5 gwei x $69 = $0.0035: below the floor, so the floor applies
    expect(
      surchargeFormula({
        gasPerItem: 50_806n,
        gasPriceWei: GWEI / 2n,
        nativeUsdMicros: 69_000_000n,
        minMicros: 5000n,
      }),
    ).toBe(5000n);
  });

  test('2 x gasPerItem x gasPrice x nativeUsd (rounded up) when above the minimum', () => {
    const s = surchargeFormula({
      gasPerItem: 50_806n,
      gasPriceWei: 5n * GWEI,
      nativeUsdMicros: 69_000_000n,
      minMicros: 5000n,
    });
    // 2*50806*5e9 wei = 5.0806e14 wei = 5.0806e-4 HYPE x $69 = $0.0350563 -> 35057 micros
    expect(s).toBe(35_057n);
  });

  test('always covers 2x the gas cost it was computed from', () => {
    for (const price of [1n, 20_000_000n, 5n * GWEI]) {
      for (const native of [5n * 1_000_000n, 200n * 1_000_000n]) {
        const s = surchargeFormula({
          gasPerItem: X402_GAS_PER_ITEM,
          gasPriceWei: price,
          nativeUsdMicros: native,
          minMicros: 0n,
        });
        const costMicros = (X402_GAS_PER_ITEM * price * native) / 10n ** 18n;
        expect(s).toBeGreaterThanOrEqual(2n * costMicros);
      }
    }
  });
});

describe('gasPerItem (total gas incl. L1 via estimateGas)', () => {
  test('uses the estimate slope when it exceeds the measured execution gas', async () => {
    const r = await gasPerItem({ estimateBatchGas: async (n) => 100_000n + BigInt(n) * 90_000n });
    expect(r).toEqual({ value: 90_000n + X402_GAS_BASE / X402_EXPECTED_BATCH_SIZE, source: 'estimate' });
  });
  test('uses max(measured, estimate): a lower estimate never wins', async () => {
    const r = await gasPerItem({ estimateBatchGas: async (n) => 100_000n + BigInt(n) * 40_000n });
    expect(r).toEqual({ value: X402_GAS_PER_ITEM_EFFECTIVE, source: 'measured' });
  });
  test('falls back to measured when estimateGas fails', async () => {
    const r = await gasPerItem({
      estimateBatchGas: async () => {
        throw new Error('rpc down');
      },
    });
    expect(r.source).toBe('measured');
  });
});

describe('refreshSurcharge / currentSurchargeMicros', () => {
  test('stores kv(x402:surcharge) and serves it', async () => {
    const d = deps({ estimateBatchGas: async (n) => 100_000n + BigInt(n) * 200_000n });
    const rec = await refreshSurcharge(d);
    expect(rec.gasSource).toBe('estimate');
    expect(d.kv.get(SURCHARGE_KV_KEY)).resolves.toEqual(rec);
    // slope 200000 + base/5 (13285) = 213285 gas x 2 x 0.5 gwei x $69 = $0.0147167 -> 14717 micros
    expect(await currentSurchargeMicros(d)).toBe(14_717n);
  });

  test('price read failure keeps the previous value for 15 minutes, then goes unknown', async () => {
    const kv = memKv();
    await refreshSurcharge(deps({ kv }));
    const failing = (now: string) =>
      deps({
        kv,
        now: () => new Date(now),
        nativeUsdMicros: async () => {
          throw new Error('price sources down');
        },
      });
    const kept = await refreshSurcharge(failing('2026-10-23T12:10:00Z'));
    expect(kept.nativeUsdMicros).toBe('69000000');
    expect(kept.surchargeMicros).not.toBeNull();
    const unknown = await refreshSurcharge(failing('2026-10-23T12:30:00Z'));
    expect(unknown.surchargeMicros).toBeNull();
    resetSurchargeMemo();
    expect(await currentSurchargeMicros(failing('2026-10-23T12:30:30Z'))).toBeNull();
  });

  test('a stale record is recomputed inline', async () => {
    const kv = memKv();
    await refreshSurcharge(deps({ kv }));
    resetSurchargeMemo();
    const later = deps({
      kv,
      now: () => new Date('2026-10-23T13:00:00Z'),
      nativeUsdMicros: async () => 138n * 1_000_000n,
    });
    const v = await currentSurchargeMicros(later);
    expect(v).toBe(8_845n); // doubled HYPE price; measured per-item + base/5 amortised
  });
});
