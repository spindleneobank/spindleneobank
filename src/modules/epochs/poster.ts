import { erc20Abi, spindleClaimsAbi } from '@spindle/shared/abi';
import { and, desc, eq, gt, inArray, ne } from 'drizzle-orm';
import type { Address, Hex } from 'viem';
import { config } from '../../config';
import { auditLog, epochs, kv } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { requireAddress } from '../../lib/contracts';
import { type KeeperTxInput, type KeeperTxResult, keeperAccount, sendKeeperTx } from '../../lib/keeper';
import { logger } from '../../lib/logger';
import { publicClient } from '../../lib/viem';
import { dbRef } from '../auth/constants';
import { cosignSettings, postRootCall, postRootCosignedAbi } from './cosign';
import type { EpochRow } from './service';

export type OnchainRoot = { root: Hex; totalEarned: bigint; postedAt: bigint };

/** Everything the poster reads from the chain (injectable). */
export interface PosterChain {
  maxPostedEpoch(): Promise<bigint>;
  lastEpoch(): Promise<bigint>;
  root(epoch: bigint): Promise<OnchainRoot>;
  maxEpochIncrease(): Promise<bigint>;
  /** USDC.balanceOf(claims) */
  poolBalance(): Promise<bigint>;
  totalClaimed(): Promise<bigint>;
  keeperNative(): Promise<bigint>;
  /** null = not found (yet) */
  receiptStatus(hash: Hex): Promise<'success' | 'reverted' | null>;
  /** SpindleClaims.cosigner(); only read when a cosigner is configured. */
  cosigner?(): Promise<Address>;
}

export interface PosterDeps {
  chain: PosterChain;
  send(input: KeeperTxInput): Promise<KeeperTxResult>;
  claims: Address;
  criticalNativeWei: bigint;
  now(): Date;
  /** Independent root cosigner; undefined = legacy 3-argument postRoot. */
  cosigner?: Address;
  /** EIP-712 chain id of the cosignature (defaults to CHAIN_ID). */
  chainId?: number;
}

export const postingKey = (epoch: bigint) => `epoch:posting:${epoch}`;
export const ALERT_KEY = 'epoch:alert';
/** A `posting` epoch whose tx never shows up and whose root is not on chain is re-armed after this long. */
export const POSTING_STALE_MS = 15 * 60_000;

export function defaultPosterDeps(): PosterDeps {
  const claims = requireAddress('claims');
  const usdc = requireAddress('usdc');
  const read = <T>(functionName: string, args: unknown[] = []) =>
    publicClient.readContract({
      address: claims,
      abi: spindleClaimsAbi,
      functionName,
      args,
    } as never) as Promise<T>;
  return {
    claims,
    criticalNativeWei: BigInt(config.KEEPER_CRITICAL_NATIVE_WEI),
    now: () => new Date(),
    send: sendKeeperTx,
    cosigner: cosignSettings.address,
    chainId: cosignSettings.chainId,
    chain: {
      maxPostedEpoch: () => read<bigint>('maxPostedEpoch'),
      lastEpoch: () => read<bigint>('lastEpoch'),
      async root(epoch) {
        const r = await read<readonly [Hex, bigint, bigint, boolean]>('roots', [epoch]);
        return { root: r[0], totalEarned: r[1], postedAt: r[2] };
      },
      maxEpochIncrease: () => read<bigint>('maxEpochIncrease'),
      poolBalance: () =>
        publicClient.readContract({
          address: usdc,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [claims],
        }) as Promise<bigint>,
      totalClaimed: () => read<bigint>('totalClaimed'),
      keeperNative: () => publicClient.getBalance({ address: keeperAccount().address }),
      async receiptStatus(hash) {
        try {
          return (await publicClient.getTransactionReceipt({ hash })).status;
        } catch {
          return null;
        }
      },
      cosigner: () =>
        publicClient.readContract({ address: claims, abi: postRootCosignedAbi, functionName: 'cosigner' }),
    },
  };
}

/**
 * SpindleClaims parameters the config must match. `epochSeconds` is null on a SpindleClaims deployed before the
 * epoch bound, which has no such getter.
 */
export type ClaimsParams = { claimDelay: bigint; epochSeconds: bigint | null };

export async function readClaimsParams(claims: Address = requireAddress('claims')): Promise<ClaimsParams> {
  // throws when the chain can't be read at all
  const claimDelay = (await publicClient.readContract({
    address: claims,
    abi: spindleClaimsAbi,
    functionName: 'claimDelay',
  })) as bigint;
  const epochSeconds = await (
    publicClient.readContract({
      address: claims,
      abi: spindleClaimsAbi,
      functionName: 'epochSeconds',
    }) as Promise<bigint>
  ).catch(() => null);
  return { claimDelay, epochSeconds };
}

/** What differs between the chain and the config; empty when everything that exists matches. */
export function claimsParamMismatches(
  onchain: ClaimsParams,
  cfg: { epochSeconds: number; claimDelaySeconds: number } = {
    epochSeconds: config.EPOCH_SECONDS,
    claimDelaySeconds: config.CLAIM_DELAY_SECONDS,
  },
): string[] {
  const out: string[] = [];
  if (onchain.claimDelay !== BigInt(cfg.claimDelaySeconds))
    out.push(
      `SpindleClaims.claimDelay is ${onchain.claimDelay}, CLAIM_DELAY_SECONDS is ${cfg.claimDelaySeconds}`,
    );
  if (onchain.epochSeconds !== null && onchain.epochSeconds !== BigInt(cfg.epochSeconds))
    out.push(`SpindleClaims.epochSeconds is ${onchain.epochSeconds}, EPOCH_SECONDS is ${cfg.epochSeconds}`);
  return out;
}

/**
 * Run when the worker starts. A wrong claim delay makes the app offer claims the contract refuses (or hide ones it
 * accepts); a wrong epoch length makes roots revert with EpochInFuture. Alerts, never blocks.
 */
export async function checkClaimsParams(read: () => Promise<ClaimsParams> = () => readClaimsParams()) {
  const problems = claimsParamMismatches(await read());
  if (problems.length > 0)
    await sendAlert('claims-params', 'critical', 'SpindleClaims parameters differ from the backend config', {
      problems,
    });
  return problems;
}

/**
 * How much the next build may add to the newest unvetoed epoch so that its root can be posted: the contract
 * accepts `onchainPrevTotal + maxEpochIncrease` at most, so this is `cap - (dbBaseTotal - onchainPrevTotal)`.
 * Passed to `buildEpoch` as `maxIncrease`, it makes a backlog post in steps instead of freezing payouts.
 *
 * Unposted epochs already over that limit can never be posted, and cumulatives cannot shrink below their base,
 * so they are retired as vetoed and their events go back into the pool. Null when the chain cannot be read: no
 * build then, since one could not be known to fit.
 */
export async function buildHeadroom(deps: PosterDeps = defaultPosterDeps()): Promise<bigint | null> {
  let limit: bigint;
  try {
    const [last, cap] = await Promise.all([deps.chain.lastEpoch(), deps.chain.maxEpochIncrease()]);
    limit = (last === 0n ? 0n : (await deps.chain.root(last)).totalEarned) + cap;
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'epoch headroom read failed');
    return null;
  }
  const retired = await dbRef.db
    .update(epochs)
    .set({ status: 'vetoed' })
    .where(and(inArray(epochs.status, ['built', 'failed']), gt(epochs.totalEarnedUsdcMicros, limit)))
    .returning({ epoch: epochs.epoch });
  for (const { epoch } of retired) {
    logger.warn(
      { epoch: epoch.toString() },
      'unposted epoch over maxEpochIncrease retired; re-posting in steps',
    );
    await dbRef.db.insert(auditLog).values({
      actor: 'system:epoch-poster',
      action: 'epoch.retired',
      subject: epoch.toString(),
      details: { reason: 'over maxEpochIncrease', limit: limit.toString() },
    });
  }
  const [base] = await dbRef.db
    .select({ total: epochs.totalEarnedUsdcMicros })
    .from(epochs)
    .where(ne(epochs.status, 'vetoed'))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  const headroom = limit - (base?.total ?? 0n);
  return headroom > 0n ? headroom : 0n;
}

/**
 * Compares the newest root on-chain with what this database built. A root we did not build means the keeper key is
 * being used by someone else, and only a guardian veto inside the claim delay can stop it being paid.
 */
export async function checkLatestRoot(deps: PosterDeps): Promise<'ok' | 'mismatch' | 'none'> {
  const last = await deps.chain.lastEpoch();
  if (last === 0n) return 'none';
  const onchain = await deps.chain.root(last);
  const [row] = await dbRef.db.select({ root: epochs.root }).from(epochs).where(eq(epochs.epoch, last));
  if (row?.root.toLowerCase() === onchain.root.toLowerCase()) return 'ok';
  // keyed by the root too, so a different bad root for the same epoch is never deduped away
  await sendAlert(
    `root-mismatch:${last}:${onchain.root.toLowerCase()}`,
    'critical',
    'On-chain root differs from the database: veto it now',
    {
      epoch: last.toString(),
      onchain: onchain.root,
      built: row?.root ?? null,
      postedAt: onchain.postedAt.toString(),
    },
  );
  return 'mismatch';
}

export type PostOutcome =
  | { kind: 'posted'; epoch: bigint; txHash: Hex; gasUsed?: bigint }
  | { kind: 'posting'; epoch: bigint; txHash: Hex | null }
  | { kind: 'failed'; epoch: bigint; reason: string }
  | { kind: 'noop'; reason: string };

/**
 * Admin-visible alert: structured error log always; audit_log row and the `epoch:alert` kv entry once per
 * (epoch, reason) so a retrying job does not flood them.
 */
export async function raiseEpochAlert(epoch: bigint, reason: string, extra: Record<string, unknown> = {}) {
  const details = { epoch: epoch.toString(), reason, ...extra };
  logger.error(details, 'epoch post blocked');
  const root = typeof extra.onchain === 'string' ? `:${extra.onchain.toLowerCase()}` : '';
  await sendAlert(
    `epoch:${details.epoch}:${reason}${root}`,
    'critical',
    `Epoch post blocked: ${reason}`,
    details,
  );
  const db = dbRef.db;
  const [cur] = await db.select().from(kv).where(eq(kv.key, ALERT_KEY));
  const prev = cur?.value as { epoch?: string; reason?: string } | undefined;
  if (prev?.epoch === details.epoch && prev?.reason === reason) return;
  await db.insert(auditLog).values({
    actor: 'system:epoch-poster',
    action: 'epoch.post_failed',
    subject: details.epoch,
    details,
  });
  const value = { ...details, at: new Date().toISOString() };
  await db
    .insert(kv)
    .values({ key: ALERT_KEY, value })
    .onConflictDoUpdate({ target: kv.key, set: { value, updatedAt: new Date() } });
}

/** Marks the moment the tx was sent (or its hash saved); the stale re-arm timer runs from here. */
async function markPostingSince(epoch: bigint, at: Date) {
  const value = { since: at.toISOString() };
  await dbRef.db
    .insert(kv)
    .values({ key: postingKey(epoch), value })
    .onConflictDoUpdate({ target: kv.key, set: { value, updatedAt: new Date() } });
}

async function postingSince(epoch: bigint, now: Date): Promise<Date> {
  const [r] = await dbRef.db
    .select()
    .from(kv)
    .where(eq(kv.key, postingKey(epoch)));
  const v = (r?.value as { since?: string } | undefined)?.since;
  if (v) return new Date(v);
  await markPostingSince(epoch, now); // legacy row without a marker: start the clock now
  return now;
}

async function setStatus(epoch: bigint, from: string[], set: Partial<typeof epochs.$inferInsert>) {
  await dbRef.db
    .update(epochs)
    .set(set)
    .where(and(eq(epochs.epoch, epoch), inArray(epochs.status, from)));
}

async function fail(
  epoch: bigint,
  reason: string,
  extra: Record<string, unknown> = {},
): Promise<PostOutcome> {
  await setStatus(epoch, ['built', 'posting', 'failed'], { status: 'failed' });
  await raiseEpochAlert(epoch, reason, extra);
  return { kind: 'failed', epoch, reason };
}

/** Resolves a `posting` epoch by reading the chain. Re-arms (never blindly re-sends) only when the tx is gone. */
export async function reconcilePosting(row: EpochRow, deps: PosterDeps): Promise<PostOutcome> {
  const onchain = await deps.chain.root(row.epoch);
  if (onchain.postedAt > 0n) {
    if (onchain.root.toLowerCase() === row.root.toLowerCase()) {
      await setStatus(row.epoch, ['posting', 'built', 'failed'], {
        status: 'posted',
        postedAt: new Date(Number(onchain.postedAt) * 1000),
        claimsAddress: deps.claims.toLowerCase(),
      });
      return { kind: 'posted', epoch: row.epoch, txHash: (row.txHash ?? '0x') as Hex };
    }
    return fail(row.epoch, 'onchain root differs from built root', {
      onchain: onchain.root,
      built: row.root,
    });
  }
  const st = row.txHash ? await deps.chain.receiptStatus(row.txHash as Hex) : null;
  if (st === 'reverted') return fail(row.epoch, 'postRoot reverted', { txHash: row.txHash });
  if (
    st === null &&
    deps.now().getTime() - (await postingSince(row.epoch, deps.now())).getTime() > POSTING_STALE_MS
  ) {
    await setStatus(row.epoch, ['posting'], { status: 'built', txHash: null });
    logger.warn({ epoch: row.epoch.toString() }, 'posting epoch has no tx receipt and no root; re-armed');
  }
  return { kind: 'posting', epoch: row.epoch, txHash: (row.txHash as Hex | null) ?? null };
}

/** Prechecks then postRoot. Never sends when a precheck fails. */
export async function postEpoch(epoch: bigint, deps: PosterDeps = defaultPosterDeps()): Promise<PostOutcome> {
  const [row] = await dbRef.db.select().from(epochs).where(eq(epochs.epoch, epoch));
  if (!row) return { kind: 'noop', reason: 'unknown epoch' };
  if (row.status === 'posted' || row.status === 'vetoed') return { kind: 'noop', reason: row.status };
  if (row.status === 'posting') return reconcilePosting(row, deps);

  const c = deps.chain;
  let pre: {
    maxPosted: bigint;
    prevTotal: bigint;
    cap: bigint;
    pool: bigint;
    claimed: bigint;
    native: bigint;
  };
  try {
    const [maxPosted, last, cap, pool, claimed, nativeBal] = await Promise.all([
      c.maxPostedEpoch(),
      c.lastEpoch(),
      c.maxEpochIncrease(),
      c.poolBalance(),
      c.totalClaimed(),
      c.keeperNative(),
    ]);
    const prevTotal = last === 0n ? 0n : (await c.root(last)).totalEarned;
    pre = { maxPosted, prevTotal, cap, pool, claimed, native: nativeBal };
  } catch (err) {
    // Cannot verify -> do not post. Status unchanged, next run retries.
    logger.error(
      { epoch: epoch.toString(), err: err instanceof Error ? err.message : String(err) },
      'epoch precheck read failed',
    );
    return { kind: 'noop', reason: 'chain read failed' };
  }
  const total = row.totalEarnedUsdcMicros;
  const info = {
    totalEarned: total.toString(),
    prevTotal: pre.prevTotal.toString(),
    cap: pre.cap.toString(),
    pool: pre.pool.toString(),
    totalClaimed: pre.claimed.toString(),
    maxPosted: pre.maxPosted.toString(),
  };
  if (epoch <= pre.maxPosted) return fail(epoch, 'epoch not above maxPostedEpoch', info);
  if (total < pre.prevTotal) return fail(epoch, 'totalEarned below previous root', info);
  if (total - pre.prevTotal > pre.cap) return fail(epoch, 'maxEpochIncrease exceeded; post in steps', info);
  const owed = total - pre.claimed;
  if (pre.pool < owed)
    return fail(epoch, 'insolvent: claims pool below owed', {
      ...info,
      owed: owed.toString(),
      shortfall: (owed - pre.pool).toString(),
    });
  if (pre.native < deps.criticalNativeWei)
    return fail(epoch, 'keeper gas below critical', { ...info, keeperNative: pre.native.toString() });

  const call = await postRootCall(row, deps);
  if (call.kind === 'wait') return { kind: 'noop', reason: call.reason };
  if (call.kind === 'fail') return fail(epoch, call.reason, { ...info, ...call.extra });
  const data = call.data;

  await setStatus(epoch, ['built', 'failed'], {
    status: 'posting',
    claimsAddress: deps.claims.toLowerCase(),
  });
  await markPostingSince(epoch, deps.now());
  let res: KeeperTxResult;
  try {
    res = await deps.send({ to: deps.claims, data, label: `postRoot:${epoch}` });
  } catch (err) {
    // Node definitively rejected the tx (nothing broadcast): safe to retry later.
    await setStatus(epoch, ['posting'], { status: 'built' });
    await raiseEpochAlert(epoch, 'keeper send rejected', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { kind: 'failed', epoch, reason: 'keeper send rejected' };
  }
  if (res.status === 'success') {
    // If the indexer raced us it already set posted/postedAt; the status guard keeps its values.
    await setStatus(epoch, ['posting'], { status: 'posted', txHash: res.hash, postedAt: deps.now() });
    logger.info({ epoch: epoch.toString(), hash: res.hash, gasUsed: res.gasUsed.toString() }, 'root posted');
    return { kind: 'posted', epoch, txHash: res.hash, gasUsed: res.gasUsed };
  }
  if (res.status === 'reverted') {
    await dbRef.db.update(epochs).set({ txHash: res.hash }).where(eq(epochs.epoch, epoch));
    return fail(epoch, 'postRoot reverted', { txHash: res.hash });
  }
  await setStatus(epoch, ['posting'], { txHash: res.hash });
  await markPostingSince(epoch, deps.now());
  logger.warn({ epoch: epoch.toString(), hash: res.hash }, 'postRoot outcome unknown; epoch stays posting');
  return { kind: 'posting', epoch, txHash: res.hash };
}

/**
 * Posts the newest pending epoch. Older built/failed ones are superseded: the contract needs ascending epochs
 * and every newer tree already contains their balances. Failed epochs that have a tx hash (reverted) are not retried.
 */
export async function postPending(deps: PosterDeps = defaultPosterDeps()): Promise<PostOutcome> {
  const [head] = await dbRef.db
    .select()
    .from(epochs)
    .where(inArray(epochs.status, ['built', 'posting', 'failed']))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  if (!head) return { kind: 'noop', reason: 'nothing pending' };
  const [newer] = await dbRef.db
    .select({ e: epochs.epoch })
    .from(epochs)
    .where(eq(epochs.status, 'posted'))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  if (newer && newer.e > head.epoch) return { kind: 'noop', reason: 'superseded' };
  if (head.status === 'failed' && head.txHash) return { kind: 'noop', reason: 'failed after broadcast' };
  return postEpoch(head.epoch, deps);
}
