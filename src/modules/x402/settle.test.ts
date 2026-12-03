/**
 * Regression tests for audit M-3b: a payer wallet jammed x402 settlement through the gas estimate. On Elysium an
 * `eth_estimateGas` without fee fields runs with `block.basefee == 0`; a wallet that is cheap then and burns its whole
 * Permit2 cap when mined made `estimate x 1.2` too small, so the mined batch reverted `BatchGasTooLow`. Variant: a
 * wallet whose revert data the vault copies outside the cap. The chain here is a gas model of the current
 * BuyerVault (numbers measured with forge, see settleGas.ts), plus items that revert any tx holding them, even alone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { buyerVaultAbi } from '@spindle/shared/abi';
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { x402Payments } from '../../db/schema';
import type { X402Payment } from '../../db/types';
import { closeRedis, getRedis } from '../../lib/redis';
import { dbRef } from '../auth/constants';
import {
  applyReceipt,
  MAX_LONE_REVERTED_PER_RUN,
  MAX_REVERTED_PER_RUN,
  MAX_SENDS_PER_RUN,
  runSettle,
  SETTLE_REVERTED,
  type SettleDeps,
  suspectKey,
  toSettlement,
} from './settle';
import { calldataGas, MAX_SETTLE_GAS } from './settleGas';
import { BARRED_KEY } from './verify';

const VAULT = '0x969aa7de33fdfdab7c11ade6a0288ec79f12fb19' as Address;
const USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65' as Address;
const nowSec = () => Math.floor(Date.now() / 1000);

let t: TestDb;
beforeAll(async () => {
  t = await setupTestDb();
  dbRef.db = t.db;
});
afterAll(async () => {
  await t.close();
  await closeRedis();
});
beforeEach(async () => {
  await t.reset();
  const redis = getRedis();
  for (const k of await redis.keys('x402:*')) await redis.del(k);
});

/**
 * - honest: an EOA or a cheap contract wallet.
 * - burner: valid while `block.basefee == 0`, burns everything Permit2 forwards when mined (PoC `DivergentWallet`).
 * - bomb: valid while `block.basefee == 0`, reverts with ~9.8k words when mined (PoC `BombWallet`).
 * - poison: worst case beyond the PoCs: passes every simulation, and any mined tx holding it reverts, even alone.
 */
type Kind = 'honest' | 'burner' | 'bomb' | 'poison';

/** Gas model of `BuyerVault.settle` (forge, 2026-12-03; see settleGas.ts). */
const ITEM_CAP = 500_000n;
const CHECK = ITEM_CAP + ITEM_CAP / 63n + 60_000n; // the vault's `BatchGasTooLow` check before every item
const BOMB_WORDS = 9_800n;
function vaultRun(
  kinds: Kind[],
  gas: bigint,
  data: Hex,
  opts: { basefeeZero: boolean; mined: boolean; nextVault?: boolean },
): { ok: true; done: number } | { ok: false; why: string } {
  let left = gas - 21_000n - calldataGas(data) - 1_200n;
  let mem = 0n;
  for (let i = 0; i < kinds.length; i++) {
    // the next vault stops early with SettleStopped instead of reverting
    if (left < CHECK) return opts.nextVault ? { ok: true, done: i } : { ok: false, why: 'BatchGasTooLow' };
    const k = kinds[i];
    if (k === 'poison' && opts.mined) return { ok: false, why: 'poison' };
    let cost = 45_000n;
    if (!opts.basefeeZero && (k === 'burner' || k === 'bomb')) cost = ITEM_CAP + 5_000n;
    if (!opts.basefeeZero && k === 'bomb') {
      // `catch (bytes memory reason)` copies the revert data outside the cap; memory grows across the batch
      const next = mem + BOMB_WORDS;
      cost += 3n * BOMB_WORDS + (next * next - mem * mem) / 512n;
      mem = next;
    }
    if (left < cost) return { ok: false, why: 'out of gas' };
    left -= cost;
  }
  return { ok: true, done: kinds.length };
}

const idsOf = (data: Hex) =>
  (decodeFunctionData({ abi: buyerVaultAbi, data }).args[0] as readonly { paymentId: Hex }[]).map((x) =>
    x.paymentId.toLowerCase(),
  );

/** The keeper's old limit: `eth_estimateGas` (no fee fields, basefee 0) x 1.2, found by binary search. */
function legacyLimit(kinds: Kind[], data: Hex): bigint {
  let lo = 21_000n;
  let hi = MAX_SETTLE_GAS;
  while (hi - lo > 1_000n) {
    const mid = (lo + hi) / 2n;
    if (vaultRun(kinds, mid, data, { basefeeZero: true, mined: false }).ok) hi = mid;
    else lo = mid;
  }
  return (hi * 12n) / 10n;
}

const logFor = (r: X402Payment, ok: boolean, i: number) => ({
  address: VAULT,
  topics: encodeEventTopics({
    abi: buyerVaultAbi,
    eventName: ok ? 'Settled' : 'SettleFailed',
    args: { paymentId: r.paymentId as Hex, payer: r.payer as Address },
  }),
  data: ok
    ? encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }],
        [r.usedMicros, r.surchargeMicros as bigint],
      )
    : encodeAbiParameters([{ type: 'bytes4' }], ['0x00000000']),
  logIndex: i,
});

/**
 * A chain running the vault model. `send` gets the keeper input: the keeper simulates it with fee fields set (a
 * revert there throws, nothing is mined), then mines it with the given gas.
 */
function chain(kinds: Map<string, Kind>, opts: { nextVault?: boolean } = {}) {
  const txs = new Map<Hex, { ok: boolean; ids: string[] }>();
  const log = { sends: [] as { n: number; gas: bigint; mined: boolean; reverted: boolean }[] };
  const send: SettleDeps['send'] = async (input) => {
    if (input.gas === undefined) throw new Error('settle must pass a fixed gas limit');
    const ids = idsOf(input.data as Hex);
    const ks = ids.map((id) => kinds.get(id) ?? 'honest');
    const sim = vaultRun(ks, input.gas, input.data as Hex, { basefeeZero: false, mined: false, ...opts });
    if (!sim.ok) {
      log.sends.push({ n: ids.length, gas: input.gas, mined: false, reverted: false });
      throw new Error(`CallExecutionError: execution reverted: ${sim.why}`);
    }
    const run = vaultRun(ks, input.gas, input.data as Hex, { basefeeZero: false, mined: true, ...opts });
    const hash = `0x${(txs.size + 1).toString(16).padStart(64, '0')}` as Hex;
    txs.set(hash, { ok: run.ok, ids: run.ok ? ids.slice(0, run.done) : [] });
    log.sends.push({ n: ids.length, gas: input.gas, mined: true, reverted: !run.ok });
    return run.ok
      ? { hash, status: 'success', gasUsed: 1n, effectiveGasPrice: 1n }
      : { hash, status: 'reverted', gasUsed: input.gas, effectiveGasPrice: 1n };
  };
  const receipt: SettleDeps['receipt'] = async (h) => {
    const tx = txs.get(h);
    if (!tx) return null;
    if (!tx.ok) return { transactionHash: h, status: 'reverted', logs: [] } as unknown as TransactionReceipt;
    const all = await dbRef.db.select().from(x402Payments);
    const logs = tx.ids.map((id, i) => {
      const r = all.find((x) => x.paymentId === id) as X402Payment;
      return logFor(r, (kinds.get(id) ?? 'honest') === 'honest', i);
    });
    return { transactionHash: h, status: 'success', logs } as unknown as TransactionReceipt;
  };
  return { send, receipt, log };
}

const mkDeps = (c: Pick<SettleDeps, 'send' | 'receipt'>, over: Partial<SettleDeps> = {}): SettleDeps => ({
  now: nowSec,
  redis: getRedis,
  txKnown: async () => true,
  nonceUsed: async () => false,
  keeperBalanceWei: async () => 10n ** 17n,
  vault: () => VAULT,
  alert: async () => false,
  ...c,
  ...over,
});

let seq = 0;
/** Seeds closing payments in queue order (earliest deadline first), each from its own wallet. */
async function seed(kinds: Kind[], kindOf: Map<string, Kind>, from = 0) {
  const out: X402Payment[] = [];
  for (const [i, k] of kinds.entries()) {
    seq++;
    const [r] = await dbRef.db
      .insert(x402Payments)
      .values({
        paymentId: `0x${seq.toString(16).padStart(64, '0')}`,
        payer: privateKeyToAccount(generatePrivateKey()).address.toLowerCase(),
        scheme: 'exact',
        capMicros: 107_000n,
        surchargeMicros: 7000n,
        usedMicros: 50_000n,
        nonce: String(1000 + seq),
        deadline: BigInt(nowSec() + 3 * 3600 + from + i),
        validAfter: BigInt(nowSec() - 60),
        signature: `0x${'ab'.repeat(65)}`,
        permit: { permitted: { token: USDC, amount: '107000' }, nonce: String(1000 + seq), deadline: '0' },
        status: 'closing',
        closedAt: new Date(),
      })
      .returning();
    kindOf.set((r as X402Payment).paymentId, k);
    out.push(r as X402Payment);
  }
  return out;
}

const all = () => dbRef.db.select().from(x402Payments);
const barred = async (p: string) => (await getRedis().sismember(BARRED_KEY, p.toLowerCase())) === 1;
async function expectOutcome(kindOf: Map<string, Kind>) {
  for (const r of await all()) {
    const k = kindOf.get(r.paymentId);
    if (k === 'honest') {
      expect(r.status).toBe('settled');
      expect(await barred(r.payer)).toBe(false);
    } else {
      expect(r.status).toBe('failed');
      expect(await barred(r.payer)).toBe(true);
    }
  }
}

describe('settlement: a payer wallet that games the gas estimate (M-3b)', () => {
  test('the model reproduces the PoC: with estimate x 1.2 one burner of five reverts the mined batch', async () => {
    const kindOf = new Map<string, Kind>();
    const rows = await seed(['burner', 'honest', 'honest', 'honest', 'honest'], kindOf);
    const data = encodeFunctionData({
      abi: buyerVaultAbi,
      functionName: 'settle',
      args: [rows.map(toSettlement)],
    });
    const ks = rows.map((r) => kindOf.get(r.paymentId) as Kind);
    expect(vaultRun(ks, legacyLimit(ks, data), data, { basefeeZero: false, mined: true })).toEqual({
      ok: false,
      why: 'BatchGasTooLow',
    });
  });

  test('a burner at the head of a full queue fails alone in one tx; the 24 honest settle', async () => {
    const kindOf = new Map<string, Kind>();
    await seed(['burner', ...Array<Kind>(24).fill('honest')], kindOf);
    const c = chain(kindOf);
    const sum = await runSettle(mkDeps(c));
    expect(sum).toMatchObject({ settled: 24, failed: 1, requeued: 0 });
    expect(c.log.sends).toHaveLength(1);
    expect(c.log.sends[0]?.reverted).toBe(false);
    expect(c.log.sends[0]?.gas).toBeLessThanOrEqual(MAX_SETTLE_GAS);
    await expectOutcome(kindOf);
    // the burner failed through its own SettleFailed event, not through isolation
    expect((await all()).find((r) => kindOf.get(r.paymentId) === 'burner')?.failReason).toBe('0x00000000');
  });

  test('a full batch of burners still fits the gas limit: every one fails alone in one tx', async () => {
    const kindOf = new Map<string, Kind>();
    await seed(Array<Kind>(25).fill('burner'), kindOf);
    const c = chain(kindOf);
    expect(await runSettle(mkDeps(c))).toMatchObject({ settled: 0, failed: 25, requeued: 0 });
    expect(c.log.sends).toHaveLength(1);
    await expectOutcome(kindOf);
  });

  test('a lone return-data bomb fits the per-item budget and fails with its own event', async () => {
    const kindOf = new Map<string, Kind>();
    await seed(['bomb', 'honest', 'honest'], kindOf);
    const c = chain(kindOf);
    expect(await runSettle(mkDeps(c))).toMatchObject({ settled: 2, failed: 1, requeued: 0 });
    expect(c.log.sends.map((s) => s.reverted)).toEqual([false]);
    await expectOutcome(kindOf);
  });

  test('many bombs in one batch: split until each fails alone; honest settle in the same run', async () => {
    const kindOf = new Map<string, Kind>();
    await seed([...Array<Kind>(12).fill('bomb'), ...Array<Kind>(13).fill('honest')], kindOf);
    const c = chain(kindOf);
    const sum = await runSettle(mkDeps(c));
    expect(sum).toMatchObject({ settled: 13, failed: 12, requeued: 0 });
    expect(c.log.sends.every((s) => s.gas <= MAX_SETTLE_GAS)).toBe(true);
    expect(c.log.sends.filter((s) => s.reverted)).toHaveLength(0); // the simulation (fee fields set) caught them
    await expectOutcome(kindOf);
  });

  test('a payment that reverts any tx, even alone, at the head of the queue: honest settle, it is barred', async () => {
    const kindOf = new Map<string, Kind>();
    await seed(['poison', ...Array<Kind>(24).fill('honest')], kindOf);
    const c = chain(kindOf);
    const sum = await runSettle(mkDeps(c));
    expect(sum).toMatchObject({ settled: 24, failed: 1, isolated: 1, requeued: 0 });
    await expectOutcome(kindOf);
    expect((await all()).find((r) => kindOf.get(r.paymentId) === 'poison')?.failReason).toBe(SETTLE_REVERTED);
    expect(c.log.sends.filter((s) => s.reverted).length).toBeLessThanOrEqual(
      MAX_REVERTED_PER_RUN + MAX_LONE_REVERTED_PER_RUN,
    );
  });

  test('a tx with only SettleFailed events is no proof: a payment that reverts alone is then not blamed', async () => {
    const kindOf = new Map<string, Kind>();
    const rows = await seed(['burner', 'poison'], kindOf);
    const c = chain(kindOf);
    const sum = await runSettle(mkDeps(c));
    expect(sum).toMatchObject({ settled: 0, failed: 1, isolated: 0, requeued: 1 });
    const [burner, poison] = rows as [X402Payment, X402Payment];
    expect(await barred(burner.payer)).toBe(true); // its own SettleFailed
    expect(await barred(poison.payer)).toBe(false);
    expect((await all()).find((r) => r.id === poison.id)?.status).toBe('closing');
  });

  test('a stream of poison payments ahead of the honest ones cannot starve them: bounded runs, nobody honest barred', async () => {
    const kindOf = new Map<string, Kind>();
    // 8 poison payments at the head of the queue, 17 honest behind them; 4 more poison arrive, first in line, each run
    const first = await seed(
      [...Array<Kind>(8).fill('poison'), ...Array<Kind>(17).fill('honest')],
      kindOf,
      1000,
    );
    const honest = first.filter((r) => kindOf.get(r.paymentId) === 'honest');
    const c = chain(kindOf);
    const deps = mkDeps(c);
    let runs = 0;
    const pending = async () =>
      (await all()).filter((r) => kindOf.get(r.paymentId) === 'honest' && r.status !== 'settled').length;
    while ((await pending()) > 0 && runs < 6) {
      runs++;
      await seed(Array<Kind>(4).fill('poison'), kindOf, -runs * 10);
      const sum = await runSettle(deps);
      expect(sum.skipped).toBeUndefined();
      // per run: bounded sends and reverts whatever the attacker does
      expect(c.log.sends.length).toBeLessThanOrEqual(MAX_SENDS_PER_RUN * runs);
    }
    expect(await pending()).toBe(0);
    expect(runs).toBeLessThanOrEqual(3);
    for (const r of honest) expect(await barred(r.payer)).toBe(false);
    // every poison payment that has been tried is failed and barred, none settled
    for (const r of await all()) {
      if (kindOf.get(r.paymentId) !== 'poison') continue;
      expect(r.status === 'settled').toBe(false);
      if (r.status === 'failed') expect(await barred(r.payer)).toBe(true);
    }
    expect(c.log.sends.every((s) => s.gas <= MAX_SETTLE_GAS)).toBe(true);
  });

  test('when the run budget runs out, the payments of failed batches are sent alone next run', async () => {
    const kindOf = new Map<string, Kind>();
    // poison spread out: too many for one run's revert budget
    const kinds = Array.from({ length: 25 }, (_, i): Kind => (i % 3 === 0 ? 'poison' : 'honest'));
    await seed(kinds, kindOf);
    const c = chain(kindOf);
    const deps = mkDeps(c);
    await runSettle(deps);
    const left = (await all()).filter((r) => r.status === 'closing');
    for (const r of left) expect(Number(await getRedis().hget(suspectKey(r.id), 'marks'))).toBeGreaterThan(0);
    const before = c.log.sends.length;
    for (let i = 0; i < 4 && (await all()).some((r) => r.status === 'closing'); i++) await runSettle(deps);
    // suspects only ever went alone after the first run
    expect(c.log.sends.slice(before).every((s) => s.n === 1)).toBe(true);
    await expectOutcome(kindOf);
  });
});

describe('settlement: receipts of a vault that stops a batch early (SettleStopped)', () => {
  test('items without an outcome event in a successful receipt are retried, never failed', async () => {
    const kindOf = new Map<string, Kind>();
    await seed(Array<Kind>(6).fill('honest'), kindOf);
    const c = chain(kindOf);
    let first = true;
    // the first tx stops after two items (as `SettleStopped(2)` would); later txs run in full
    const deps = mkDeps({
      send: c.send,
      receipt: async (h) => {
        const rc = await c.receipt(h);
        if (rc && first) {
          first = false;
          return { ...rc, logs: rc.logs.slice(0, 2) };
        }
        return rc;
      },
    });
    const sum = await runSettle(deps);
    expect(sum).toMatchObject({ settled: 6, failed: 0, requeued: 0 });
    expect(c.log.sends.map((s) => s.n)).toEqual([6, 4]);
    await expectOutcome(kindOf);
  });

  test('with the next vault, burners and bombs stop the batch instead of reverting it; everything resolves', async () => {
    const kindOf = new Map<string, Kind>();
    await seed([...Array<Kind>(10).fill('bomb'), ...Array<Kind>(15).fill('honest')], kindOf);
    const c = chain(kindOf, { nextVault: true });
    const sum = await runSettle(mkDeps(c));
    expect(sum).toMatchObject({ settled: 15, failed: 10, requeued: 0 });
    expect(c.log.sends.filter((s) => s.reverted)).toHaveLength(0);
    await expectOutcome(kindOf);
  });

  test('a successful receipt with no item event at all puts the batch back and blames nobody', async () => {
    const kindOf = new Map<string, Kind>();
    const rows = await seed(Array<Kind>(3).fill('honest'), kindOf);
    const c = chain(kindOf);
    const deps = mkDeps({
      send: c.send,
      receipt: async (h) => ({ ...((await c.receipt(h)) as TransactionReceipt), logs: [] }),
    });
    const sum = await runSettle(deps);
    expect(sum).toMatchObject({ settled: 0, failed: 0, requeued: 3, skipped: 'send_failed' });
    expect(c.log.sends).toHaveLength(1);
    expect((await all()).every((r) => r.status === 'closing')).toBe(true);
    for (const r of rows) expect(await barred(r.payer)).toBe(false);
    // reconcile path: the same receipt applied later also requeues, never fails
    const [r0] = rows;
    const out = await applyReceipt(
      [{ ...(r0 as X402Payment), status: 'settling' }],
      {
        transactionHash: `0x${'ee'.repeat(32)}`,
        status: 'success',
        logs: [],
      } as unknown as TransactionReceipt,
      deps,
    );
    expect(out).toEqual({ settled: 0, failed: 0, requeued: 1 });
  });
});
