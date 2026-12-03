import { describe, expect, test } from 'bun:test';
import { buyerVaultAbi } from '@spindle/shared/abi';
import { type Address, encodeFunctionData, type Hex, toHex } from 'viem';
import { BATCH_SIZE } from './settle';
import {
  calldataGas,
  MAX_SETTLE_GAS,
  SETTLE_GAS_BASE,
  SETTLE_GAS_PER_ITEM,
  SETTLE_ITEM_GAS,
  settleGasLimit,
} from './settleGas';

const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65' as Address;
const item = (i: number, sig: Hex) => ({
  permit: {
    permitted: { token: USDC, amount: 107_000n },
    nonce: (1n << 200n) + BigInt(i),
    deadline: 1_800_000_000n,
  },
  payer: `0x${'ab'.repeat(20)}` as Address,
  paymentId: toHex(BigInt(i + 1) << 128n, { size: 32 }),
  surcharge: 7_000n,
  validAfter: 1_700_000_000n,
  used: 50_000n,
  signature: sig,
});
const batch = (n: number, sigBytes = 65) => {
  const sigs = Array.from(
    { length: n },
    (_, i) => `0x${((i % 255) + 1).toString(16).padStart(2, '0').repeat(sigBytes)}` as Hex,
  );
  const data = encodeFunctionData({
    abi: buyerVaultAbi,
    functionName: 'settle',
    args: [sigs.map((s, i) => item(i, s))],
  });
  return { data, sigs };
};

describe('settle gas limit (M-3b)', () => {
  test('per item covers the full Permit2 cap, the 1/64 a call keeps back and the vault reserve', () => {
    // BuyerVault reverts BatchGasTooLow when gasleft() < SETTLE_ITEM_GAS + SETTLE_ITEM_GAS / 63 + 60_000 before an item
    expect(SETTLE_GAS_PER_ITEM).toBeGreaterThanOrEqual(SETTLE_ITEM_GAS + SETTLE_ITEM_GAS / 63n + 60_000n);
    // a lone return-data bomb needed 749,061 call gas (forge, 2026-12-03): it must fit, so it fails alone
    expect(SETTLE_GAS_BASE + SETTLE_GAS_PER_ITEM).toBeGreaterThan(749_061n);
  });

  test('a full batch with typical and with large signatures stays under the cap', () => {
    for (const sigBytes of [65, 1024, 4096]) {
      const { data, sigs } = batch(BATCH_SIZE, sigBytes);
      const g = settleGasLimit(data, sigs);
      expect(g).toBeLessThanOrEqual(MAX_SETTLE_GAS);
      // 25 wallets burning their whole cap needed 12.5M call gas: the limit leaves the margin above that
      expect(g).toBeGreaterThan(12_600_000n);
    }
    expect(MAX_SETTLE_GAS).toBeLessThan(32_000_000n);
  });

  test('the limit grows with items and calldata and never depends on anything else', () => {
    const one = batch(1);
    const two = batch(2);
    const g1 = settleGasLimit(one.data, one.sigs);
    const g2 = settleGasLimit(two.data, two.sigs);
    expect(g2 - g1).toBeGreaterThanOrEqual(SETTLE_GAS_PER_ITEM);
    expect(g1).toBe(21_000n + calldataGas(one.data) + SETTLE_GAS_BASE + SETTLE_GAS_PER_ITEM);
    const big = batch(1, 65 + 1000);
    expect(settleGasLimit(big.data, big.sigs) - g1).toBeGreaterThan(1000n * 12n);
  });

  test('the largest batch the formula admits is above BATCH_SIZE and every size up to it fits', () => {
    let n = 1;
    for (; n <= 60; n++) {
      const { data, sigs } = batch(n);
      if (settleGasLimit(data, sigs) > MAX_SETTLE_GAS) break;
    }
    expect(n - 1).toBeGreaterThanOrEqual(BATCH_SIZE);
    expect(n - 1).toBeLessThan(60);
  });

  test('calldata gas counts zero and other bytes', () => {
    expect(calldataGas('0x')).toBe(0n);
    expect(calldataGas('0x00ff0001')).toBe(4n + 16n + 4n + 16n);
  });
});
