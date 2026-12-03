import { desc, eq } from 'drizzle-orm';
import { epochs, kv } from '../../db/schema';
import { logger } from '../../lib/logger';
import type { JobModule } from '../../lib/modules';
import { getRedis } from '../../lib/redis';
import { dbRef } from '../auth/constants';
import { buildEpoch, nextEpochNumber } from './builder';
import { backfillClaimsAddress } from './claims-scope';
import {
  buildHeadroom,
  checkClaimsParams,
  checkLatestRoot,
  defaultPosterDeps,
  type PosterDeps,
  type PostOutcome,
  postPending,
} from './poster';
import { closedEpochAt, epochSettings, epochStarted } from './service';

export const LOCK_KEY = 'lock:epoch';
/** kv: last epoch number the builder ran for, so a skipped (unchanged) hour is not recomputed every minute. */
export const ATTEMPT_KEY = 'epoch:build-attempt';
const LOCK_TTL_S = 300;
/** Build starts this far into the new hour (late receipts for the closed hour get a couple of minutes). */
export const BUILD_DELAY_S = 120;

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

export type EpochRunResult = {
  skipped?: 'locked';
  build?: string;
  post?: PostOutcome | { kind: 'error'; error: string };
};

/** One pass: build the closed hour (minute 2+), then post whatever is pending. Idempotent. */
export async function runEpochOnce(now = new Date(), posterDeps?: PosterDeps): Promise<EpochRunResult> {
  let deps: PosterDeps;
  try {
    deps = posterDeps ?? defaultPosterDeps();
  } catch (err) {
    return { post: { kind: 'error', error: err instanceof Error ? err.message : String(err) } };
  }
  const redis = getRedis();
  const token = crypto.randomUUID();
  if ((await redis.set(LOCK_KEY, token, 'EX', LOCK_TTL_S, 'NX')) !== 'OK') return { skipped: 'locked' };
  try {
    const out: EpochRunResult = {};
    const secIntoHour = Math.floor(now.getTime() / 1000) % epochSettings.epochSeconds;
    // retires unpostable epochs first, so a veto they cause is seen below; null retries next minute
    const maxIncrease = secIntoHour >= BUILD_DELAY_S ? await buildHeadroom(deps) : null;
    if (maxIncrease !== null) {
      const [v] = await dbRef.db
        .select({ e: epochs.epoch })
        .from(epochs)
        .where(eq(epochs.status, 'vetoed'))
        .orderBy(desc(epochs.epoch))
        .limit(1);
      // one attempt per (closed hour, highest veto): a new veto triggers an immediate rebuild
      const marker = `${closedEpochAt(now)}:${v?.e ?? 0}`;
      const [att] = await dbRef.db.select().from(kv).where(eq(kv.key, ATTEMPT_KEY));
      const target = await nextEpochNumber(now);
      if (!epochStarted(target, now)) {
        // Two vetoes inside one hour push the next number past the current hour, and SpindleClaims refuses an
        // epoch that has not started (EpochInFuture). Wait for that hour instead of building a root that can't post.
        out.build = 'skipped:epoch-not-started';
      } else if ((att?.value as { epoch?: string } | undefined)?.epoch === marker) {
        out.build = 'attempted';
      } else {
        const r = await buildEpoch(target, { now, maxIncrease });
        out.build = r.kind === 'skipped' ? `skipped:${r.reason}` : r.kind;
        const value = { epoch: marker };
        await dbRef.db
          .insert(kv)
          .values({ key: ATTEMPT_KEY, value })
          .onConflictDoUpdate({ target: kv.key, set: { value, updatedAt: new Date() } });
      }
    }
    await backfillClaimsAddress(deps).catch((err) =>
      logger.warn({ err: String(err) }, 'could not backfill the claims address of posted epochs'),
    );
    await checkLatestRoot(deps).catch((err) =>
      logger.warn({ err: String(err) }, 'could not compare the latest root with the chain'),
    );
    try {
      out.post = await postPending(deps);
    } catch (err) {
      out.post = { kind: 'error', error: err instanceof Error ? err.message : String(err) };
    }
    return out;
  } finally {
    await redis.eval(RELEASE, 1, LOCK_KEY, token).catch(() => undefined);
  }
}

/** Job results are stored as JSON by the queue (and the admin route): bigint fields become strings. */
export function jsonSafe<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
}

/** Epochs currently stuck (admin visibility). */
export async function pendingEpochs() {
  return dbRef.db.select().from(epochs).where(eq(epochs.status, 'posting'));
}

export const epochJobs: JobModule = async (ctx) => {
  ctx.process('epoch', 'epoch:run', async () => {
    const res = await runEpochOnce();
    if (res.post?.kind === 'error') ctx.logger.error({ error: res.post.error }, 'epoch post errored');
    return jsonSafe(res);
  });
  await ctx.schedule('epoch', 'epoch:run', 60_000);
  // not awaited: an unreachable RPC must not hold up the worker's start
  void checkClaimsParams().catch((err) =>
    ctx.logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'could not check SpindleClaims params',
    ),
  );
};

export default epochJobs;

/** Admin job registry entries (`POST /v1/admin/jobs/:name/run`). */
export const adminJobs = {
  'epoch-build': async () => {
    const now = new Date();
    const maxIncrease = await buildHeadroom();
    if (maxIncrease === null) throw new Error('cannot read the chain to size the epoch');
    const target = await nextEpochNumber(now);
    if (!epochStarted(target, now))
      throw new Error(`epoch ${target} has not started; SpindleClaims would refuse it`);
    return jsonSafe(await buildEpoch(target, { now, maxIncrease }));
  },
  'post-root': async () => jsonSafe(await postPending()),
} as const;
