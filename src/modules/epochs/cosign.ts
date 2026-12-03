/**
 * Two-key root posting: the keeper builds and posts a root, an independent cosigner (`cosigner/`, another host and
 * key) checks it from public data and signs an EIP-712 RootApproval that SpindleClaims requires in postRoot.
 * With COSIGNER_ADDRESS empty everything here is inert and the poster uses the legacy 3-argument postRoot.
 */
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { type Address, encodeFunctionData, type Hex, isHex, parseAbi, recoverTypedDataAddress } from 'viem';
import { config } from '../../config';
import { epochBalances, epochs, kv } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { requireAddress } from '../../lib/contracts';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { dbRef } from '../auth/constants';
import type { PosterDeps } from './poster';
import { type EpochRow, latestPostedEpoch } from './service';

/** Runtime settings (config is frozen; tests override). Empty address = legacy posting. */
export const cosignSettings: { address: Address | undefined; chainId: number } = {
  address: config.COSIGNER_ADDRESS as Address | undefined,
  chainId: config.CHAIN_ID,
};

/** postRoot of SpindleClaims before the cosigner (the contracts deployed until the cosigner redeploy). */
export const postRootLegacyAbi = parseAbi([
  'function postRoot(uint64 epoch, bytes32 root, uint256 totalEarned)',
]);
/** postRoot of SpindleClaims with a cosigner. */
export const postRootCosignedAbi = parseAbi([
  'function postRoot(uint64 epoch, bytes32 root, uint256 totalEarned, bytes cosignature)',
  'function cosigner() view returns (address)',
]);

export const ROOT_APPROVAL_TYPES = {
  RootApproval: [
    { name: 'epoch', type: 'uint64' },
    { name: 'root', type: 'bytes32' },
    { name: 'totalEarned', type: 'uint256' },
  ],
} as const;

export type RootApproval = { epoch: bigint; root: Hex; totalEarned: bigint };

/** EIP-712 typed data SpindleClaims checks the cosignature against. */
export function rootApprovalTypedData(claims: Address, chainId: number, msg: RootApproval) {
  return {
    domain: { name: 'SpindleClaims', version: '2', chainId, verifyingContract: claims },
    types: ROOT_APPROVAL_TYPES,
    primaryType: 'RootApproval' as const,
    message: msg,
  };
}

const SIG_RE = /^0x[0-9a-fA-F]{130}$/;

/** True when `signature` is the configured cosigner's approval of exactly this (epoch, root, totalEarned). */
export async function isValidCosignature(
  signature: string,
  msg: RootApproval,
  ctx: { claims: Address; chainId: number; cosigner: Address },
): Promise<boolean> {
  if (!SIG_RE.test(signature) || !isHex(signature)) return false;
  try {
    const signer = await recoverTypedDataAddress({
      ...rootApprovalTypedData(ctx.claims, ctx.chainId, msg),
      signature,
    });
    return signer.toLowerCase() === ctx.cosigner.toLowerCase();
  } catch {
    return false;
  }
}

/** Statuses an epoch can still be posted from. */
const UNPOSTED = ['built', 'posting', 'failed'] as const;

/**
 * The epoch the poster would post next, when it is waiting for a cosignature: the newest built/failed epoch that
 * is not superseded by a newer posted one, has not been broadcast and has no stored cosignature.
 */
export async function awaitingCosignature(): Promise<EpochRow | undefined> {
  const [head] = await dbRef.db
    .select()
    .from(epochs)
    .where(inArray(epochs.status, [...UNPOSTED]))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  if (!head || head.status === 'posting' || head.txHash || head.cosignature) return undefined;
  const [newer] = await dbRef.db
    .select({ e: epochs.epoch })
    .from(epochs)
    .where(eq(epochs.status, 'posted'))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  if (newer && newer.e > head.epoch) return undefined;
  return head;
}

/** Public `GET /v1/epochs/pending-approval` body. Leaves become public at posting anyway (`/v1/epochs/:epoch/tree`). */
export async function pendingApprovalView() {
  if (!cosignSettings.address) throw new AppError('NOT_FOUND', 'Root cosigning is not enabled.', 404);
  const row = await awaitingCosignature();
  if (!row) throw new AppError('NOT_FOUND', 'No epoch is waiting for a cosignature.', 404);
  const leaves = await dbRef.db
    .select({ owner: epochBalances.owner, cumulative: epochBalances.cumulativeUsdcMicros })
    .from(epochBalances)
    .where(eq(epochBalances.epoch, row.epoch))
    .orderBy(asc(epochBalances.owner));
  const prev = await latestPostedEpoch();
  return {
    chainId: cosignSettings.chainId,
    claims: requireAddress('claims').toLowerCase(),
    epoch: Number(row.epoch),
    root: row.root,
    totalEarned: row.totalEarnedUsdcMicros.toString(),
    previousEpoch: prev ? Number(prev.epoch) : null,
    leaves: leaves.map((l) => ({ owner: l.owner, cumulative: l.cumulative.toString() })),
  };
}

/** Verifies and stores the cosigner's signature for `epoch`. 400 on anything that is not a valid approval. */
export async function submitCosignature(epoch: bigint, signature: string) {
  const cosigner = cosignSettings.address;
  if (!cosigner) throw new AppError('NOT_FOUND', 'Root cosigning is not enabled.', 404);
  const [row] = await dbRef.db.select().from(epochs).where(eq(epochs.epoch, epoch));
  if (!row || !(UNPOSTED as readonly string[]).includes(row.status))
    throw new AppError('VALIDATION', 'Epoch is not waiting for a cosignature.', 400);
  const ok = await isValidCosignature(
    signature,
    { epoch, root: row.root as Hex, totalEarned: row.totalEarnedUsdcMicros },
    { claims: requireAddress('claims'), chainId: cosignSettings.chainId, cosigner },
  );
  if (!ok) throw new AppError('VALIDATION', 'Signature is not the cosigner’s approval of this root.', 400);
  await dbRef.db
    .update(epochs)
    .set({ cosignature: signature.toLowerCase() })
    .where(and(eq(epochs.epoch, epoch), inArray(epochs.status, [...UNPOSTED])));
  return { epoch: Number(epoch), stored: true };
}

/** Alert when an epoch that passed every precheck still has no cosignature after this long. */
export const COSIGN_ALERT_MS = 30 * 60_000;
export const cosignWaitKey = (epoch: bigint) => `epoch:cosign-wait:${epoch}`;

export type CosignedPost =
  | { kind: 'send'; data: Hex }
  | { kind: 'wait'; reason: string }
  | { kind: 'fail'; reason: string; extra: Record<string, unknown> };

/** Since when the poster has been waiting for this epoch's cosignature (the clock starts on the first wait). */
async function waitingSince(epoch: bigint, now: Date): Promise<Date> {
  const key = cosignWaitKey(epoch);
  await dbRef.db
    .insert(kv)
    .values({ key, value: { since: now.toISOString() } })
    .onConflictDoNothing();
  const [r] = await dbRef.db.select().from(kv).where(eq(kv.key, key));
  const since = (r?.value as { since?: string } | undefined)?.since;
  return since ? new Date(since) : now;
}

/**
 * The postRoot calldata for `row`, once the poster may send it. Legacy (no cosigner configured): the 3-argument call.
 * Cosigned: the 4-argument call with the stored cosignature, only when that signature is the configured cosigner's
 * approval of this root for this Claims and chain, and the contract names the same cosigner.
 */
export async function postRootCall(row: EpochRow, deps: PosterDeps): Promise<CosignedPost> {
  const args = [row.epoch, row.root as Hex, row.totalEarnedUsdcMicros] as const;
  if (!deps.cosigner)
    return {
      kind: 'send',
      data: encodeFunctionData({ abi: postRootLegacyAbi, functionName: 'postRoot', args }),
    };
  const epoch = row.epoch.toString();
  if (!row.cosignature) {
    const now = deps.now();
    const since = await waitingSince(row.epoch, now);
    const waitedMs = now.getTime() - since.getTime();
    logger.info({ epoch, waitedMs }, 'epoch root waits for the cosigner');
    if (waitedMs > COSIGN_ALERT_MS)
      await sendAlert(`epoch:${epoch}:cosignature`, 'critical', 'Epoch root has no cosignature', {
        epoch,
        root: row.root,
        totalEarned: row.totalEarnedUsdcMicros.toString(),
        waitedMin: Math.floor(waitedMs / 60_000),
        hint: 'the cosigner is down or refuses this root: check its logs before anything else',
      });
    return { kind: 'wait', reason: 'awaiting cosignature' };
  }
  const valid = await isValidCosignature(
    row.cosignature,
    { epoch: row.epoch, root: row.root as Hex, totalEarned: row.totalEarnedUsdcMicros },
    { claims: deps.claims, chainId: deps.chainId ?? cosignSettings.chainId, cosigner: deps.cosigner },
  );
  if (!valid) {
    // signed for another Claims/chain/cosigner (config changed since): drop it, the cosigner signs again
    await dbRef.db.update(epochs).set({ cosignature: null }).where(eq(epochs.epoch, row.epoch));
    logger.warn({ epoch }, 'stored cosignature no longer valid for this config; cleared');
    return { kind: 'wait', reason: 'awaiting cosignature' };
  }
  if (deps.chain.cosigner) {
    let onchain: Address;
    try {
      onchain = await deps.chain.cosigner();
    } catch (err) {
      logger.error(
        { epoch, err: err instanceof Error ? err.message : String(err) },
        'cosigner() read failed',
      );
      return { kind: 'wait', reason: 'chain read failed' };
    }
    if (onchain.toLowerCase() !== deps.cosigner.toLowerCase())
      return {
        kind: 'fail',
        reason: 'cosigner mismatch: COSIGNER_ADDRESS differs from SpindleClaims.cosigner()',
        extra: { onchain, configured: deps.cosigner },
      };
  }
  return {
    kind: 'send',
    data: encodeFunctionData({
      abi: postRootCosignedAbi,
      functionName: 'postRoot',
      args: [...args, row.cosignature as Hex],
    }),
  };
}
