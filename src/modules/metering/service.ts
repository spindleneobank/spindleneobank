import { and, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { config } from '../../config';
import { claims, earningEvents, epochBalances, epochs, nodes } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { EarningKind } from '../../shared/enums';
import { dbRef } from '../auth/constants';

/** A posted root becomes claimable this long after posting: SpindleClaims.claimDelay (CLAIM_DELAY_SECONDS). */
export const CLAIM_DELAY_MS = config.CLAIM_DELAY_SECONDS * 1000;
/** The worker builds a closed hour's root this long after the hour ends (epochs/jobs BUILD_DELAY_S). */
export const ROOT_BUILD_DELAY_MS = 120_000;

export const meteringSettings = {
  epochSeconds: config.EPOCH_SECONDS,
  minClaimMicros: BigInt(config.CLAIM_MIN_USDC_MICROS),
};

const big = (v: unknown): bigint =>
  BigInt(v === null || v === undefined ? 0 : (v as string | number | bigint));

export async function earningsSummary(owner: string, now: Date = new Date()) {
  const o = owner.toLowerCase();
  const db = dbRef.db;
  const [{ total } = { total: 0 }] = await db
    .select({ total: sql<string>`coalesce(sum(${earningEvents.usdcMicros}), 0)` })
    .from(earningEvents)
    .where(eq(earningEvents.owner, o));
  const [{ claimed } = { claimed: 0 }] = await db
    .select({ claimed: sql<string>`coalesce(sum(${claims.amountUsdcMicros}), 0)` })
    .from(claims)
    .where(and(eq(claims.owner, o), eq(claims.status, 'confirmed')));
  const [latest] = await db
    .select()
    .from(epochs)
    .where(eq(epochs.status, 'posted'))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  // the newest posted root that is already past the claim delay
  const [claimableEpoch] = await db
    .select()
    .from(epochs)
    .where(and(eq(epochs.status, 'posted'), lte(epochs.postedAt, new Date(now.getTime() - CLAIM_DELAY_MS))))
    .orderBy(desc(epochs.epoch))
    .limit(1);
  const cumulativeAt = async (epoch: bigint | undefined) => {
    if (epoch === undefined) return 0n;
    const [bal] = await db
      .select({ c: epochBalances.cumulativeUsdcMicros })
      .from(epochBalances)
      .where(and(eq(epochBalances.owner, o), eq(epochBalances.epoch, epoch)));
    return bal?.c ?? 0n;
  };
  const cumulative = await cumulativeAt(claimableEpoch?.epoch);
  const cumulativeLatest =
    latest?.epoch === claimableEpoch?.epoch ? cumulative : await cumulativeAt(latest?.epoch);
  const totalEarned = big(total);
  const claimedMicros = big(claimed);
  const claimable = cumulative > claimedMicros ? cumulative - claimedMicros : 0n;
  const pending = totalEarned > cumulative ? totalEarned - cumulative : 0n;
  // pending = unlocking (in a posted root, inside the claim delay) + awaiting a root
  const unlocking = cumulativeLatest > cumulative ? cumulativeLatest - cumulative : 0n;
  const awaitingRoot = pending > unlocking ? pending - unlocking : 0n;
  const periodMs = meteringSettings.epochSeconds * 1000;
  let nextRootAtMs: number | null = null;
  if (awaitingRoot > 0n) {
    // the oldest earning not yet in a posted root decides which hour's root picks it up next
    const [{ ts } = { ts: null }] = await db
      .select({ ts: sql<Date | string | null>`min(${earningEvents.ts})` })
      .from(earningEvents)
      .where(
        and(
          eq(earningEvents.owner, o),
          latest ? or(isNull(earningEvents.epoch), gt(earningEvents.epoch, latest.epoch)) : undefined,
        ),
      );
    const oldest = ts ? new Date(ts).getTime() : now.getTime();
    nextRootAtMs = (Math.floor(oldest / periodMs) + 1) * periodMs + ROOT_BUILD_DELAY_MS;
  }
  const [counts] = await db
    .select({
      total: sql<number>`count(*)::int`,
      online: sql<number>`count(*) filter (where ${nodes.status} in ('online','busy'))::int`,
    })
    .from(nodes)
    .where(eq(nodes.owner, o));
  const claimableAtMs = latest?.postedAt ? latest.postedAt.getTime() + CLAIM_DELAY_MS : null;
  return {
    totalEarnedMicros: totalEarned.toString(),
    claimedMicros: claimedMicros.toString(),
    claimableMicros: claimable.toString(),
    pendingMicros: pending.toString(),
    unlockingMicros: unlocking.toString(),
    awaitingRootMicros: awaitingRoot.toString(),
    /** estimated posting time of the root that includes the oldest `awaitingRoot` earning (may be past: posting now) */
    nextRootAt: nextRootAtMs === null ? null : new Date(nextRootAtMs).toISOString(),
    latestEpoch: latest ? Number(latest.epoch) : null,
    nextEpochAt: new Date((Math.floor(now.getTime() / periodMs) + 1) * periodMs).toISOString(),
    claimableAt:
      claimableAtMs !== null && claimableAtMs > now.getTime() ? new Date(claimableAtMs).toISOString() : null,
    minClaimMicros: meteringSettings.minClaimMicros.toString(),
    nodes: { total: counts?.total ?? 0, online: counts?.online ?? 0 },
  };
}

export type SeriesRange = '7d' | '30d' | '90d';
const RANGE_DAYS: Record<SeriesRange, number> = { '7d': 7, '30d': 30, '90d': 90 };

/** Hourly buckets for 7d, daily for 30d/90d. `canary_withhold` and `ban_withhold` are folded into `slashMicros`, `x402_reversal` into job earnings. */
export async function earningsSeries(owner: string, range: SeriesRange, now: Date = new Date()) {
  const o = owner.toLowerCase();
  const from = new Date(now.getTime() - RANGE_DAYS[range] * 86_400_000);
  const interval = range === '7d' ? sql`interval '1 hour'` : sql`interval '1 day'`;
  const rows = await dbRef.db.execute<{ bucket: Date; job: string; floor: string; slash: string }>(sql`
    select time_bucket(${interval}, ts) as bucket,
      coalesce(sum(usdc_micros) filter (where kind in ('job','x402_reversal')), 0)::text as job,
      coalesce(sum(usdc_micros) filter (where kind = 'floor'), 0)::text as floor,
      coalesce(sum(usdc_micros) filter (where kind in ('slash','canary_withhold','ban_withhold')), 0)::text as slash
    from earning_events
    where owner = ${o} and ts >= ${from.toISOString()}::timestamptz and ts <= ${now.toISOString()}::timestamptz
    group by 1 order by 1`);
  return {
    buckets: [...rows].map((r) => ({
      ts: new Date(r.bucket).toISOString(),
      jobMicros: r.job,
      floorMicros: r.floor,
      slashMicros: r.slash,
    })),
  };
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const TS_KEY = sql`to_char(ts at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

type LedgerRow = {
  ts_key: string;
  node_id: string;
  job_id: string | null;
  kind: string;
  usdc_micros: string;
  epoch: string | null;
};

const ledgerId = (r: LedgerRow) => `${r.ts_key}|${r.node_id}|${r.kind}|${r.job_id ?? ''}`;

function parseLedgerCursor(cursor: string | undefined): [string, string, string, string] | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as unknown;
    if (!Array.isArray(v) || v.length !== 4 || v.some((x) => typeof x !== 'string')) throw new Error();
    const [ts, node, kind, job] = v as [string, string, string, string];
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
    if (!iso.test(ts) || Number.isNaN(Date.parse(ts))) throw new Error();
    if (!uuid.test(node) || !(job === '' || uuid.test(job))) throw new Error();
    if (!(EarningKind as readonly string[]).includes(kind)) throw new Error();
    return [ts, node, kind, job];
  } catch {
    throw new AppError('VALIDATION', 'Invalid cursor.');
  }
}

/** Newest first; keyset pagination over (ts, node_id, kind, job_id). */
export async function earningsLedger(owner: string, q: { cursor?: string; limit: number }) {
  const o = owner.toLowerCase();
  const cur = parseLedgerCursor(q.cursor);
  const after = cur
    ? sql`and (ts, node_id, kind, coalesce(job_id, ${NIL_UUID}::uuid)) < (${cur[0]}::timestamptz, ${cur[1]}::uuid, ${cur[2]}, ${cur[3] || NIL_UUID}::uuid)`
    : sql``;
  const rows = [
    ...(await dbRef.db.execute<LedgerRow>(sql`
    select ${TS_KEY} as ts_key, node_id, job_id, kind, usdc_micros::text as usdc_micros, epoch::text as epoch
    from earning_events where owner = ${o} ${after}
    order by ts desc, node_id desc, kind desc, coalesce(job_id, ${NIL_UUID}::uuid) desc
    limit ${q.limit + 1}`)),
  ];
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      id: ledgerId(r),
      ts: r.ts_key.replace(/\d{3}Z$/, 'Z'),
      nodeId: r.node_id,
      jobId: r.job_id,
      kind: r.kind as EarningKind,
      micros: r.usdc_micros,
      epoch: r.epoch === null ? null : Number(r.epoch),
    })),
    nextCursor:
      rows.length > q.limit && last
        ? Buffer.from(JSON.stringify([last.ts_key, last.node_id, last.kind, last.job_id ?? ''])).toString(
            'base64url',
          )
        : null,
  };
}

/**
 * One CSV cell. Text starting with `= + - @` (or tab / CR) is prefixed with `'` so spreadsheets do not
 * evaluate it as a formula; then quoted when it contains a comma, quote or newline. Numeric cells
 * (bigint / number) are written as is.
 */
export function csvCell(v: string | number | bigint | null | undefined): string {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'string') return String(v);
  let s = v;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const STATEMENT_HEADER = 'ts,node_id,job_id,kind,usdc_micros,epoch';

export async function statementCsv(owner: string, from?: Date, to?: Date): Promise<string> {
  const o = owner.toLowerCase();
  const lo = from ? sql`and ts >= ${from.toISOString()}::timestamptz` : sql``;
  const hi = to ? sql`and ts <= ${to.toISOString()}::timestamptz` : sql``;
  const rows = await dbRef.db.execute<LedgerRow>(sql`
    select ${TS_KEY} as ts_key, node_id, job_id, kind, usdc_micros::text as usdc_micros, epoch::text as epoch
    from earning_events where owner = ${o} ${lo} ${hi} order by ts asc, node_id, kind, job_id`);
  const lines = [STATEMENT_HEADER];
  for (const r of rows) {
    lines.push(
      [
        csvCell(r.ts_key),
        csvCell(r.node_id),
        csvCell(r.job_id),
        csvCell(r.kind),
        csvCell(BigInt(r.usdc_micros)),
        csvCell(r.epoch === null ? null : BigInt(r.epoch)),
      ].join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
