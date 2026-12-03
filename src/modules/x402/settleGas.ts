import type { Hex } from 'viem';

/**
 * Gas limit of a `BuyerVault.settle` tx, from a fixed per-item budget (audit M-3b). Never from `eth_estimateGas`:
 * on Elysium (Nitro) an estimate or `eth_call` without fee fields runs with `block.basefee == 0`, so a payer wallet
 * that is cheap then and burns its whole Permit2 cap when mined made `estimate x 1.2` too small, and the mined batch
 * reverted `BatchGasTooLow` (or ran out of gas). With this budget every item gets its full cap whatever its wallet
 * does, so such a wallet only fails its own item (`SettleFailed`) and is barred.
 *
 * Measured 2026-12-03 with forge (real Permit2 bytecode, mock USDC, Cancun, basefee 0.5 gwei), call gas of
 * `settle`, i.e. without the 21k intrinsic and calldata:
 * - lowest gas limit that settles n honest items: 569,129 (n=1), 1,038,320 (10), 1,683,662 (25): ~43k per item,
 *   of which the Permit2 call is ~80.6k cold / less warm and the rest (precheck, witness hash, the two USDC transfers,
 *   the event) ~25k. On the Elysium fork with real USDC an honest item costs 50,806 (contracts/gas/settle-gas.json).
 * - n wallets that burn everything Permit2 gives them: 569,129 (1), 5,049,455 (10), 12,512,573 (25), i.e. 497.5k per
 *   item. The vault checks `gasleft() >= SETTLE_ITEM_GAS + SETTLE_ITEM_GAS / 63 + 60_000` (567,936) before each item.
 * - a wallet that reverts with ~9.8k words of data (the "return-data bomb": Permit2 bubbles it up and the vault's
 *   `catch (bytes memory reason)` copies it outside the cap): 749,061 for the item alone, so ~180k outside the cap.
 *   Several in one batch cost more, as memory grows quadratically (2: 1.87M, 4: 5.24M, 6: 10.1M); a batch with
 *   that many is split by the isolation in settle.ts and each bomb then fails alone.
 * - 25 burning items with 16 KiB signatures: 12,553,304 (+1.6k per item over 65-byte ones), plus calldata.
 *
 * Per item: SETTLE_ITEM_GAS 500,000 + 500,000 / 63 (7,937, the 1/64 a call keeps back) + the non-Permit2 work,
 * whichever is larger of the vault's own 60k reserve and the ~185k a lone return-data bomb takes outside the cap
 * (= ~693k), rounded up with ~15% margin to 800k. A lone bomb (749k) then fits, so it ends in `SettleFailed` too.
 * A full batch of 25 is ~20.4M with typical calldata, under the cap; a batch over the cap is split before sending.
 *
 * The next BuyerVault reserves the same 567,936 per item but, short of it, stops with `SettleStopped(nextIndex)`
 * instead of reverting (measured there on the fork: base 66,490, honest item 51,282). An estimate cannot size a
 * batch on it at all (the least gas that does not revert just stops at item 0), and 800k per item keeps every
 * item above the reservation. settle.ts retries items left without an outcome event.
 *
 * Elysium charges no L1 data component (NodeInterface.gasEstimateL1Component returned 0, checked 2026-12-03). If that
 * changes, the node refuses the tx as "intrinsic gas too low": a systemic error that requeues and alerts, never bars.
 * Read-only probes against the public RPC the same day: `eth_call` / `eth_estimateGas` see `block.basefee == 0`
 * without fee fields and the real base fee with `gasPrice` or `maxFeePerGas` set, so the keeper's pre-send
 * simulation passes `gasPrice` (src/lib/keeper.ts).
 */
export const SETTLE_ITEM_GAS = 500_000n; // BuyerVault.SETTLE_ITEM_GAS
export const SETTLE_GAS_PER_ITEM = 800_000n;
/** `settle` entry, settler check, reentrancy guard, array decoding: ~1.2k measured beyond the first item's check. */
export const SETTLE_GAS_BASE = 100_000n;
/**
 * Per signature byte beyond what the measurements used (65): the vault copies each signature into memory for the
 * Permit2 call. Covers the copy, the linear memory cost and the quadratic one at the largest calldata the cap admits.
 */
export const SETTLE_GAS_PER_SIG_BYTE = 12n;
const MEASURED_SIG_BYTES = 65;
/** Intrinsic gas of any tx. */
export const TX_BASE_GAS = 21_000n;
/** Highest gas limit a settle tx may use: Elysium's per-tx cap is 32M (ArbGasInfo); 2M stay as headroom. */
export const MAX_SETTLE_GAS = 30_000_000n;

/**
 * Calldata gas: 4 per zero byte, 16 per other byte (Elysium prices calldata this way: checked 2026-12-03, a 4,000-byte
 * call estimates at 85,727). An EIP-7623 floor (10 / 40 per byte) would not raise the limit: settle's execution gas
 * per item is far above the 24 gas per calldata byte the floor adds.
 */
export function calldataGas(data: Hex): bigint {
  let zero = 0n;
  let nonZero = 0n;
  for (let i = 2; i < data.length; i += 2) {
    if (data[i] === '0' && data[i + 1] === '0') zero++;
    else nonZero++;
  }
  return zero * 4n + nonZero * 16n;
}

const sigBytes = (sig: string | null | undefined) => (sig ? Math.max(0, (sig.length - 2) / 2) : 0);

/**
 * Gas limit for a settle tx with calldata `data` carrying `signatures` (one per item, hex). Depends only on the item
 * count and the calldata, never on what the payers' wallets do, so no wallet can make it too small.
 */
export function settleGasLimit(data: Hex, signatures: readonly (string | null | undefined)[]): bigint {
  let extraSig = 0n;
  for (const s of signatures) extraSig += BigInt(Math.max(0, sigBytes(s) - MEASURED_SIG_BYTES));
  return (
    TX_BASE_GAS +
    calldataGas(data) +
    SETTLE_GAS_BASE +
    BigInt(signatures.length) * SETTLE_GAS_PER_ITEM +
    extraSig * SETTLE_GAS_PER_SIG_BYTE
  );
}
