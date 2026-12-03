import { buyerVaultAbi } from '@spindle/shared/abi';
import { and, asc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { type Address, encodeFunctionData, type Hex, parseEventLogs, type TransactionReceipt } from 'viem';
import { config } from '../../config';
import { x402Payments } from '../../db/schema';
import type { X402Payment } from '../../db/types';
import { sendAlert } from '../../lib/alerts';
import { requireAddress } from '../../lib/contracts';
import { type KeeperTxInput, type KeeperTxResult, keeperBalance, sendKeeperTx } from '../../lib/keeper';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { dbRef } from '../auth/constants';
import { reverseUnpaidEarnings } from '../epochs/x402-earnings';
import { CLOSING_COUNTER, closeSession, sessionExpiresAt } from './sessions';
import { MAX_SETTLE_GAS, settleGasLimit } from './settleGas';
import { BARRED_KEY, chainDeps } from './verify';

export const BATCH_SIZE = 25;
/** Payments whose Permit2 deadline is nearer than this are settled first. */
export const URGENT_SEC = 15 * 60;
/** A payment this close to its deadline can no longer be settled safely. */
export const EXPIRY_MARGIN_SEC = 60;
const SETTLE_LOCK = 'x402:settle-lock';
const SETTLE_LOCK_SEC = 600;
const STUCK_SEC = 300;
const DROPPED_SEC = 1800;
/**
 * A batch that cannot be sent, or is mined as a whole-batch revert, is split in halves, breadth first, until each
 * bad item is alone (audit M-3). A payment left unresolved after a batch holding it failed becomes a suspect
 * (`suspectKey`, audit M-3b): later runs send it alone, after the clean batch, and with a budget of its own, so
 * payments that keep breaking batches cannot use up the budget of the honest ones run after run. Payments of a
 * barred payer are suspects too. Bounds for one run: sends in total (`ISOLATION_RESERVE` of them kept for suspects),
 * mined reverts of batches and, apart, of payments sent alone (so the bad item, once alone, never uses up the
 * honest batches' budget), clean-batch sends before any tx was mined with a `Settled` event (with none, the failure
 * looks systemic), and wall time (the run lock lasts 600 s).
 */
export const MAX_SENDS_PER_RUN = 24;
export const MAX_REVERTED_PER_RUN = 6;
export const MAX_LONE_REVERTED_PER_RUN = 6;
export const MAX_SENDS_WITHOUT_PROOF = 10;
export const ISOLATION_RESERVE = 8;
/** At most this many suspects are claimed per run while clean payments wait, so suspects cannot fill the batch. */
export const MAX_SUSPECTS_PER_RUN = 12;
const CLAIM_SCAN = 4 * BATCH_SIZE;
const ISOLATE_TIME_SEC = 300;
export const suspectKey = (rowId: string) => `x402:suspect:${rowId}`;
/** Runs a payment may end unresolved (requeued) before an alert goes out. It keeps retrying until it expires. */
export const ALERT_AFTER_ATTEMPTS = 5;
const ATTEMPTS_TTL_SEC = 7 * 86_400;
export const attemptsKey = (rowId: string) => `x402:attempts:${rowId}`;
/** `failReason` of a payment that alone made its settle batch fail while other batches settled. */
export const SETTLE_REVERTED = 'settle_reverted';
/**
 * Send errors that depend on what is in the batch (a revert in estimateGas, a gas need above the cap). Anything
 * else (RPC down, keeper out of funds, lock or nonce trouble) is systemic: the batch is put back as it is.
 */
const BATCH_SPECIFIC = /revert|gas required exceeds|out of gas|exceeds block gas limit|gas limit/i;
const SYSTEMIC =
  /insufficient funds|nonce|underpriced|timed? ?out|fetch failed|network|econn|socket|rate limit/i;
export const isBatchSpecific = (err: unknown): boolean => {
  const m = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return BATCH_SPECIFIC.test(m) && !SYSTEMIC.test(m);
};

export type SettleDeps = {
  now: () => number; // unix seconds
  redis: () => Redis;
  send: (input: KeeperTxInput) => Promise<KeeperTxResult>;
  receipt: (hash: Hex) => Promise<TransactionReceipt | null>;
  /** False only when the chain positively does not know the tx (dropped); RPC errors count as known. */
  txKnown: (hash: Hex) => Promise<boolean>;
  nonceUsed: (payer: Address, nonce: bigint) => Promise<boolean>;
  keeperBalanceWei: () => Promise<bigint>;
  vault: () => Address;
  alert: typeof sendAlert;
};

export const defaultSettleDeps: SettleDeps = {
  now: () => Math.floor(Date.now() / 1000),
  redis: getRedis,
  send: sendKeeperTx,
  receipt: (hash) => publicClient.getTransactionReceipt({ hash }).catch(() => null),
  txKnown: async (hash) => {
    try {
      await publicClient.getTransaction({ hash });
      return true;
    } catch (err) {
      return !(err instanceof Error && err.name === 'TransactionNotFoundError');
    }
  },
  nonceUsed: (p, n) => chainDeps.nonceUsed(p, n),
  keeperBalanceWei: keeperBalance,
  vault: () => requireAddress('vault'),
  alert: sendAlert,
};

export function toSettlement(r: X402Payment) {
  return {
    permit: {
      permitted: {
        token: (r.permit as { permitted: { token: Address } }).permitted.token,
        amount: r.capMicros as bigint,
      },
      nonce: BigInt(r.nonce as string),
      deadline: r.deadline as bigint,
    },
    payer: r.payer as Address,
    paymentId: r.paymentId as Hex,
    surcharge: r.surchargeMicros as bigint,
    validAfter: r.validAfter as bigint,
    used: r.usedMicros,
    signature: r.signature as Hex,
  };
}

export type SettleSummary = {
  skipped?: string;
  expired: number;
  settled: number;
  failed: number;
  requeued: number;
  /** Payments failed and their payers barred because each alone made its batch fail. */
  isolated?: number;
  txHash?: Hex;
};

/** Unsettled payments past their deadline, or session TTLs that elapsed. */
async function sweep(deps: SettleDeps): Promise<number> {
  const now = deps.now();
  // sessions past their TTL stop accepting requests
  const open = await dbRef.db
    .select()
    .from(x402Payments)
    .where(and(eq(x402Payments.scheme, 'session'), eq(x402Payments.status, 'open')));
  for (const s of open)
    if (sessionExpiresAt(s) > 0 && sessionExpiresAt(s) <= now) await closeSession(s.id, deps.redis());
  // a permit that can no longer be used collects nothing, so `reverseUnpaidEarnings` drops what its jobs earned
  const expired = await dbRef.db
    .update(x402Payments)
    .set({ status: 'expired', closedAt: new Date(now * 1000) })
    .where(
      and(
        inArray(x402Payments.status, ['open', 'closing']),
        lt(x402Payments.deadline, BigInt(now + EXPIRY_MARGIN_SEC)),
      ),
    )
    .returning({ id: x402Payments.id });
  // closing with nothing to charge: nothing to settle
  const unused = await dbRef.db
    .update(x402Payments)
    .set({ status: 'expired', closedAt: new Date(now * 1000) })
    .where(
      and(
        eq(x402Payments.status, 'closing'),
        eq(x402Payments.usedMicros, 0n),
        eq(x402Payments.reservedMicros, 0n),
      ),
    )
    .returning({ id: x402Payments.id });
  return expired.length + unused.length;
}

/** `settling` rows left behind by a crash or an unknown tx outcome. */
async function reconcileSettling(deps: SettleDeps): Promise<void> {
  const rows = await dbRef.db.select().from(x402Payments).where(eq(x402Payments.status, 'settling'));
  const cutoff = (deps.now() - STUCK_SEC) * 1000;
  for (const r of rows) {
    if ((r.closedAt?.getTime() ?? 0) > cutoff) continue; // closedAt doubles as "claimed at" while settling
    if (r.settleTx) {
      const rc = await deps.receipt(r.settleTx as Hex);
      if (rc) {
        await applyReceipt([r], rc, deps);
        continue;
      }
      // No receipt. After 30 min, a tx the chain does not know at all was dropped: re-queue (the Permit2 nonce
      // prevents a double spend). A pending/known tx keeps waiting; we never re-send while it may still land.
      if (
        (r.closedAt?.getTime() ?? 0) <= (deps.now() - DROPPED_SEC) * 1000 &&
        !(await deps.txKnown(r.settleTx as Hex))
      ) {
        await dbRef.db.update(x402Payments).set({ settleTx: null }).where(eq(x402Payments.id, r.id));
        await requeue([r.id], deps);
      }
      continue;
    }
    // claimed but never sent (crash) or send outcome unknown: if the nonce is spent the indexer will deliver the event
    const spent = await deps.nonceUsed(r.payer as Address, BigInt(r.nonce as string)).catch(() => true);
    if (!spent) await requeue([r.id], deps);
  }
}

async function requeue(ids: string[], _deps: SettleDeps): Promise<void> {
  if (ids.length === 0) return;
  await dbRef.db
    .update(x402Payments)
    .set({ status: 'closing', settleTx: null })
    .where(and(inArray(x402Payments.id, ids), eq(x402Payments.status, 'settling')));
}

/**
 * Puts back payments a run tried but could not settle, counting the attempt per payment. Nobody is barred: after
 * `ALERT_AFTER_ATTEMPTS` runs a person is alerted, and the payment keeps retrying until its deadline.
 */
async function requeueUnresolved(rows: X402Payment[], deps: SettleDeps, cause: string): Promise<void> {
  if (rows.length === 0) return;
  await requeue(
    rows.map((r) => r.id),
    deps,
  );
  const redis = deps.redis();
  let most = 0;
  for (const r of rows) {
    const n = await redis.incr(attemptsKey(r.id));
    await redis.expire(attemptsKey(r.id), ATTEMPTS_TTL_SEC);
    most = Math.max(most, n);
  }
  if (most >= ALERT_AFTER_ATTEMPTS) {
    await deps.alert('x402:settle-stuck', 'critical', 'x402 payments keep failing to settle', {
      payments: rows.length,
      attempts: most,
      cause: cause.slice(0, 300),
    });
  }
}

async function bar(payer: string, deps: Pick<SettleDeps, 'redis'>): Promise<void> {
  await deps.redis().sadd(BARRED_KEY, payer.toLowerCase());
  // the wallet's other sessions stop now too, and whatever they used goes to settlement
  const others = await dbRef.db
    .select({ id: x402Payments.id })
    .from(x402Payments)
    .where(
      and(
        eq(x402Payments.payer, payer.toLowerCase()),
        eq(x402Payments.scheme, 'session'),
        eq(x402Payments.status, 'open'),
      ),
    );
  for (const { id } of others) await closeSession(id, deps.redis());
}

/** Bars the payer if this payment ended `failed`. True if it did. */
export async function barUnlessSettled(
  paymentRowId: string,
  payer: string,
  deps: Pick<SettleDeps, 'redis'>,
): Promise<boolean> {
  const [row] = await dbRef.db
    .select({ status: x402Payments.status })
    .from(x402Payments)
    .where(eq(x402Payments.id, paymentRowId));
  if (row?.status !== 'failed') return false;
  await bar(payer, deps);
  return true;
}

/**
 * Apply Settled / SettleFailed logs of a mined tx (the indexer applies the same events idempotently). Returns the
 * rows with no per-item event: the whole tx reverted, or (a vault that stops a batch early, `SettleStopped`) the
 * item was not attempted. Those are never failed or barred here.
 */
async function applyLogs(
  rows: X402Payment[],
  rc: TransactionReceipt,
  deps: SettleDeps,
): Promise<{ settled: number; failed: number; missing: X402Payment[] }> {
  const out = { settled: 0, failed: 0 };
  const byId = new Map(rows.map((r) => [r.paymentId.toLowerCase(), r]));
  const logs = parseEventLogs({
    abi: buyerVaultAbi,
    logs: rc.logs,
    eventName: ['Settled', 'SettleFailed'],
  }).filter((l) => l.address.toLowerCase() === deps.vault().toLowerCase());
  const seen = new Set<string>();
  for (const l of logs) {
    const args = l.args as { paymentId: Hex; payer: Address; used?: bigint; reason?: Hex };
    const row = byId.get(args.paymentId.toLowerCase());
    if (!row) continue;
    seen.add(row.id);
    if (l.eventName === 'Settled') {
      await dbRef.db
        .update(x402Payments)
        .set({
          status: 'settled',
          usedMicros: args.used ?? row.usedMicros,
          settleTx: rc.transactionHash,
          closedAt: new Date(),
        })
        .where(and(eq(x402Payments.id, row.id), eq(x402Payments.status, 'settling')));
      out.settled++;
    } else {
      const upd = await dbRef.db
        .update(x402Payments)
        .set({
          status: 'failed',
          failReason: String(args.reason ?? '').toLowerCase(),
          settleTx: rc.transactionHash,
          closedAt: new Date(),
        })
        .where(and(eq(x402Payments.id, row.id), eq(x402Payments.status, 'settling')))
        .returning({ id: x402Payments.id });
      if (upd.length > 0) out.failed++;
      // the indexer may have recorded this first, either way: bar on the final state, never on a settled payment
      if (await barUnlessSettled(row.id, row.payer, deps)) {
        logger.warn(
          { paymentId: row.paymentId, payer: row.payer, reason: args.reason },
          'x402: settlement failed; payer barred',
        );
      }
    }
  }
  return { ...out, missing: rows.filter((r) => !seen.has(r.id)) };
}

/** `applyLogs`, then puts the rows without an event back to `closing` (the next run tries them again). */
export async function applyReceipt(
  rows: X402Payment[],
  rc: TransactionReceipt,
  deps: SettleDeps,
): Promise<{ settled: number; failed: number; requeued: number }> {
  const { missing, ...out } = await applyLogs(rows, rc, deps);
  // whole tx reverted, or an item was not attempted: never bar here. The next run claims them again and splits the
  // batch if it still fails; a payment that never settles alerts after a few runs and expires at its deadline.
  await requeueUnresolved(missing, deps, `settle tx ${rc.transactionHash} left no event for these items`);
  return { ...out, requeued: missing.length };
}

type Phase = 'clean' | 'suspects';

type Isolation = {
  started: number;
  sends: number;
  /** Mined reverts of batches of two or more. */
  reverted: number;
  /** Mined reverts of a payment sent alone, per phase: never charged to the batches' budget. */
  loneReverted: Record<Phase, number>;
  /** Sends kept back from batches for payments that go alone. */
  reserve: number;
  /**
   * Txs mined with a `Settled` event: proof that the keeper, the RPC and the vault (its success path too) work in
   * this run. A tx with only `SettleFailed` events proves less: a systemic fault in the success path (say, USDC
   * refusing the treasury) would revert every honest payment alone, and those payers must not be barred for it.
   */
  proven: number;
  /** Rows of a batch that failed as a whole (`suspectKey` if they end the run unresolved). */
  tainted: Set<string>;
  stop: boolean;
  cause: string;
  settled: number;
  failed: number;
  txHash?: Hex;
  /** Payments that failed alone in a batch of one. Guilty only if another sub-batch settled in the same run. */
  suspects: { row: X402Payment; tx?: Hex; cause: string }[];
  unresolved: X402Payment[];
};

/**
 * Sends one settle tx for `rows` and applies its receipt. Returns a batch-specific failure, or null when the run
 * must stop: a systemic send error (the rows go back unresolved) or an unknown outcome (the rows keep the hash).
 */
async function sendBatch(
  rows: X402Payment[],
  iso: Isolation,
  deps: SettleDeps,
): Promise<{ ok: true; rest: X402Payment[] } | { ok: false; tx?: Hex; cause: string } | null> {
  const data = encodeFunctionData({
    abi: buyerVaultAbi,
    functionName: 'settle',
    args: [rows.map(toSettlement)],
  });
  // a fixed budget per item, never an estimate a payer's wallet can steer (audit M-3b; see settleGas.ts)
  const gas = settleGasLimit(
    data,
    rows.map((r) => r.signature),
  );
  // batches are cut to the cap before they get here; a lone item over it (a signature of megabytes) cannot settle
  if (gas > MAX_SETTLE_GAS)
    return { ok: false, cause: `settle needs ${gas} gas, over the ${MAX_SETTLE_GAS} cap` };
  iso.sends++;
  // a run with several sends can outlast the lock; while it holds, no other run can reconcile these settling rows
  await deps.redis().expire(SETTLE_LOCK, SETTLE_LOCK_SEC);
  let res: KeeperTxResult;
  try {
    res = await deps.send({ to: deps.vault(), data, gas, label: 'x402-settle' });
  } catch (err) {
    // definitely not broadcast
    if (isBatchSpecific(err)) return { ok: false, cause: String(err) };
    logger.error({ err: String(err) }, 'x402: settle not sent; will retry');
    iso.stop = true;
    iso.cause = String(err);
    iso.unresolved.push(...rows);
    return null;
  }
  iso.txHash = res.hash;
  const rc = res.status === 'unknown' ? null : await deps.receipt(res.hash);
  if (!rc) {
    // never re-send: record the hash so reconcile / the indexer can finish it, and send nothing more this run
    await dbRef.db
      .update(x402Payments)
      .set({ settleTx: res.hash })
      .where(
        inArray(
          x402Payments.id,
          rows.map((r) => r.id),
        ),
      );
    iso.stop = true;
    iso.cause ||= `settle tx ${res.hash} outcome unknown`;
    return null;
  }
  if (res.status === 'reverted' || rc.status === 'reverted') {
    return { ok: false, tx: res.hash, cause: `settle tx ${res.hash} reverted` };
  }
  const applied = await applyLogs(rows, rc, deps);
  iso.settled += applied.settled;
  iso.failed += applied.failed;
  if (applied.missing.length === rows.length) {
    // mined without a single item event: the vault ran none of them (wrong address, or a limit too low to start).
    // Nothing a payer can cause: stop and put the rows back without blaming anyone.
    iso.stop = true;
    iso.cause ||= `settle tx ${res.hash} was mined without any item event`;
    iso.unresolved.push(...rows);
    return null;
  }
  if (applied.settled > 0) iso.proven++;
  // items after the vault stopped early (`SettleStopped`, next vault) were not attempted: try them again
  return { ok: true, rest: applied.missing };
}

type Task = { rows: X402Payment[]; pair?: { firstOk?: boolean }; second?: boolean };

/**
 * Settles `batches`, splitting a failing batch in halves, breadth first so the clean halves settle (and prove the
 * chain works) before the search goes deeper. A second half whose first half settled after their parent failed must
 * hold the fault, so it is split without a send of its own. A batch of one is always sent by itself before it can be
 * blamed. `phase` picks the budget: the clean batch, or suspects sent alone.
 */
async function settleBatches(
  batches: X402Payment[][],
  phase: Phase,
  iso: Isolation,
  deps: SettleDeps,
): Promise<void> {
  const queue: Task[] = batches.map((rows) => ({ rows }));
  const overBudget = (lone: boolean) =>
    deps.now() - iso.started > ISOLATE_TIME_SEC ||
    iso.sends >= MAX_SENDS_PER_RUN - (phase === 'clean' ? iso.reserve : 0) ||
    (lone ? iso.loneReverted[phase] >= MAX_LONE_REVERTED_PER_RUN : iso.reverted >= MAX_REVERTED_PER_RUN) ||
    (phase === 'clean' && iso.proven === 0 && iso.sends >= MAX_SENDS_WITHOUT_PROOF);
  for (let t = queue.shift(); t; t = queue.shift()) {
    const { rows } = t;
    const lone = rows.length === 1;
    const splitOnly = !lone && t.second === true && t.pair?.firstOk === true;
    if (iso.stop || (!splitOnly && overBudget(lone))) {
      if (!iso.stop) iso.cause ||= 'settle isolation budget used up';
      iso.unresolved.push(...rows);
      continue;
    }
    if (!splitOnly) {
      let r = await sendBatch(rows, iso, deps);
      // a lone item that failed only in simulation (free) is tried once more, so one flaky answer cannot blame it
      if (r && !r.ok && !r.tx && lone) r = await sendBatch(rows, iso, deps);
      if (t.pair && !t.second) t.pair.firstOk = r?.ok === true && r.rest.length === 0;
      if (r === null) continue;
      if (r.ok) {
        if (r.rest.length > 0) queue.push({ rows: r.rest });
        continue;
      }
      if (r.tx) {
        if (lone) iso.loneReverted[phase]++;
        else iso.reverted++;
      }
      iso.cause ||= r.cause;
      for (const row of rows) iso.tainted.add(row.id);
      if (lone) {
        iso.suspects.push({ row: rows[0] as X402Payment, cause: r.cause, ...(r.tx ? { tx: r.tx } : {}) });
        continue;
      }
      logger.warn({ items: rows.length, cause: r.cause }, 'x402: settle batch failed; splitting it');
    }
    const mid = Math.ceil(rows.length / 2);
    const pair = {};
    queue.push({ rows: rows.slice(0, mid), pair }, { rows: rows.slice(mid), pair, second: true });
  }
}

/** Fails a payment that alone broke its batch and bars its payer through the same path as a `SettleFailed`. */
async function failIsolated(s: Isolation['suspects'][number], deps: SettleDeps): Promise<boolean> {
  const upd = await dbRef.db
    .update(x402Payments)
    .set({ status: 'failed', failReason: SETTLE_REVERTED, settleTx: s.tx ?? null, closedAt: new Date() })
    .where(and(eq(x402Payments.id, s.row.id), eq(x402Payments.status, 'settling')))
    .returning({ id: x402Payments.id });
  if (upd.length === 0) return false;
  if (await barUnlessSettled(s.row.id, s.row.payer, deps)) {
    logger.warn(
      { paymentId: s.row.paymentId, payer: s.row.payer, cause: s.cause },
      'x402: payment alone made its settle batch fail; payer barred',
    );
    await deps.alert(
      `x402:settle-isolated:${s.row.payer}`,
      'warning',
      'x402 payer barred: its payment made settle batches fail',
      { payer: s.row.payer, paymentId: s.row.paymentId },
    );
  }
  return true;
}

/** Cuts `rows` (in order) into batches whose gas limit stays under the cap. */
function fitToCap(rows: X402Payment[]): X402Payment[][] {
  const out: X402Payment[][] = [];
  let cur: X402Payment[] = [];
  const limit = (b: X402Payment[]) =>
    settleGasLimit(
      encodeFunctionData({ abi: buyerVaultAbi, functionName: 'settle', args: [b.map(toSettlement)] }),
      b.map((r) => r.signature),
    );
  for (const r of rows) {
    if (cur.length > 0 && limit([...cur, r]) > MAX_SETTLE_GAS) {
      out.push(cur);
      cur = [];
    }
    cur.push(r);
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * Suspicion per row: `rank` = times it ended a run unresolved after its batch failed (+1000 if its payer is barred),
 * `since` = when that first happened. Rows not listed are clean.
 */
type Suspicion = { rank: number; since: number };
async function suspicions(rows: X402Payment[], deps: SettleDeps): Promise<Map<string, Suspicion>> {
  const redis = deps.redis();
  const out = new Map<string, Suspicion>();
  for (const r of rows) {
    const [marks, since] = await redis.hmget(suspectKey(r.id), 'marks', 'since');
    const barred = (await redis.sismember(BARRED_KEY, r.payer.toLowerCase())) === 1;
    if (Number(marks ?? 0) > 0 || barred) {
      out.set(r.id, { rank: (barred ? 1_000 : 0) + Number(marks ?? 0), since: Number(since ?? 0) });
    }
  }
  return out;
}

/**
 * Suspects of `rows`, least suspect first, then the longest suspected (stable: then queue order). Newer suspects wait
 * behind older ones, so a stream of new bad payments cannot keep the honest payments of an old failed batch from
 * their turn; one that fails alone again ranks behind those that have not.
 */
function suspectsOf(rows: X402Payment[], s: Map<string, Suspicion>): X402Payment[] {
  const at = (r: X402Payment) => s.get(r.id) ?? { rank: 0, since: 0 };
  return rows.filter((r) => s.has(r.id)).sort((a, b) => at(a).rank - at(b).rank || at(a).since - at(b).since);
}

/**
 * Picks up to `BATCH_SIZE` of `ready` (in queue order): at most `MAX_SUSPECTS_PER_RUN` suspects unless there are not
 * enough clean payments to fill the batch, so suspects cannot crowd out the clean payments behind them.
 */
function pickClaim(ready: X402Payment[], s: Map<string, Suspicion>): X402Payment[] {
  const clean = ready.filter((r) => !s.has(r.id));
  const suspects = suspectsOf(ready, s);
  const nSuspects = Math.min(suspects.length, Math.max(MAX_SUSPECTS_PER_RUN, BATCH_SIZE - clean.length));
  const picked = new Set([...suspects.slice(0, nSuspects), ...clean.slice(0, BATCH_SIZE - nSuspects)]);
  return ready.filter((r) => picked.has(r));
}

/**
 * Settles a claimed batch. A bad item normally fails alone with `SettleFailed`: the gas limit gives every item its
 * full Permit2 cap whatever its wallet does (audit M-3b). One that still makes the whole batch fail is isolated by
 * splitting the batch, so the honest items settle now; one that stays unresolved is a suspect, and later runs send
 * it alone after the clean batch. A payment that fails alone is failed and its payer barred only if another tx was
 * mined with a `Settled` event in the same run. Otherwise the fault may be the keeper, the RPC or the vault:
 * everything goes back and nobody is barred.
 */
async function settleClaimed(
  claimed: X402Payment[],
  deps: SettleDeps,
): Promise<Omit<SettleSummary, 'expired' | 'skipped'> & { systemic: boolean }> {
  const suspicion = await suspicions(claimed, deps);
  const clean = claimed.filter((r) => !suspicion.has(r.id));
  const suspects = suspectsOf(claimed, suspicion);
  const iso: Isolation = {
    started: deps.now(),
    sends: 0,
    reverted: 0,
    loneReverted: { clean: 0, suspects: 0 },
    reserve: Math.min(suspects.length, ISOLATION_RESERVE),
    proven: 0,
    tainted: new Set(),
    stop: false,
    cause: '',
    settled: 0,
    failed: 0,
    suspects: [],
    unresolved: [],
  };
  await settleBatches(fitToCap(clean), 'clean', iso, deps);
  // suspects one by one: a bad one costs its own tx and the suspects' revert budget, never the clean batch's
  await settleBatches(
    suspects.map((r) => [r]),
    'suspects',
    iso,
    deps,
  );
  let isolated = 0;
  const unresolved = [...iso.unresolved];
  for (const s of iso.suspects) {
    if (iso.proven === 0) unresolved.push(s.row);
    else if (await failIsolated(s, deps)) isolated++;
  }
  await requeueUnresolved(unresolved, deps, iso.cause);
  const redis = deps.redis();
  for (const r of unresolved) {
    if (!iso.tainted.has(r.id)) continue;
    await redis.hincrby(suspectKey(r.id), 'marks', 1);
    await redis.hsetnx(suspectKey(r.id), 'since', String(deps.now()));
    await redis.expire(suspectKey(r.id), ATTEMPTS_TTL_SEC);
  }
  return {
    settled: iso.settled,
    failed: iso.failed + isolated,
    requeued: unresolved.length,
    isolated,
    ...(iso.txHash ? { txHash: iso.txHash } : {}),
    systemic: iso.proven === 0 && unresolved.length > 0,
  };
}

/**
 * One settlement run: sweep expiries, claim up to 25 `closing` payments (urgent first), send
 * `BuyerVault.settle` through the keeper and apply the receipt logs. One bad item only fails itself, even one that
 * makes the whole batch fail (see `settleClaimed`).
 */
export async function runSettle(deps: SettleDeps = defaultSettleDeps): Promise<SettleSummary> {
  const redis = deps.redis();
  const got = await redis.set(SETTLE_LOCK, '1', 'EX', SETTLE_LOCK_SEC, 'NX');
  if (got !== 'OK') return { skipped: 'locked', expired: 0, settled: 0, failed: 0, requeued: 0 };
  try {
    const sum: SettleSummary = { expired: 0, settled: 0, failed: 0, requeued: 0 };
    sum.expired = await sweep(deps);
    await reconcileSettling(deps);
    await reverseUnpaidEarnings(dbRef.db);
    await redis.set(CLOSING_COUNTER, 0);

    // postRoot has priority: settlement runs on a critical keeper (it is cheap) but leaves half the critical
    // threshold untouched for the next postRoot.
    const bal = await deps.keeperBalanceWei();
    if (bal < BigInt(config.KEEPER_CRITICAL_NATIVE_WEI) / 2n) {
      return { ...sum, skipped: 'keeper_balance_reserved_for_post_root' };
    }

    const now = deps.now();
    const claimed = await dbRef.db.transaction(async (tx) => {
      const ready = await tx
        .select()
        .from(x402Payments)
        .where(
          and(
            eq(x402Payments.status, 'closing'),
            sql`${x402Payments.usedMicros} > 0`,
            or(eq(x402Payments.reservedMicros, 0n), lt(x402Payments.closedAt, new Date((now - 1800) * 1000))),
            sql`${x402Payments.deadline} >= ${BigInt(now + EXPIRY_MARGIN_SEC)}`,
          ),
        )
        .orderBy(
          sql`(${x402Payments.deadline} < ${BigInt(now + URGENT_SEC)}) desc`,
          asc(x402Payments.deadline),
        )
        .limit(CLAIM_SCAN)
        .for('update', { skipLocked: true });
      if (ready.length === 0) return [];
      // the rows past the pick stay `closing`; their lock ends with this transaction
      const picked = pickClaim(ready, await suspicions(ready, deps));
      await tx
        .update(x402Payments)
        .set({ status: 'settling', closedAt: new Date(now * 1000) })
        .where(
          inArray(
            x402Payments.id,
            picked.map((r) => r.id),
          ),
        );
      return picked;
    });
    if (claimed.length === 0) return sum;

    const { systemic, ...out } = await settleClaimed(claimed, deps);
    await reverseUnpaidEarnings(dbRef.db);
    return { ...sum, ...out, ...(systemic ? { skipped: 'send_failed' } : {}) };
  } finally {
    await redis.del(SETTLE_LOCK);
  }
}
