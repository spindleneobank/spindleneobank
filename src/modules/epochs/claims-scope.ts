/**
 * Which SpindleClaims an epoch row belongs to. A root is recorded with the Claims address it was posted to, and the
 * public epoch views only show the current Claims' epochs: after a Claims redeploy the roots posted on the old
 * contract are not claimable on the new one.
 */
import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { epochs, kv } from '../../db/schema';
import { addresses } from '../../lib/contracts';
import { logger } from '../../lib/logger';
import { dbRef } from '../auth/constants';
import type { PosterDeps } from './poster';

/** Lowercase address of the configured SpindleClaims (undefined when none is configured). */
export function currentClaimsAddress(): string | undefined {
  return addresses().claims?.toLowerCase();
}

/**
 * Rows of the current Claims: posted to it, or not posted anywhere yet. Without a configured Claims address every
 * row matches (nothing to compare with).
 */
export function onCurrentClaims(): SQL | undefined {
  const claims = currentClaimsAddress();
  if (!claims) return undefined;
  return or(
    eq(epochs.claimsAddress, claims),
    and(isNull(epochs.claimsAddress), inArray(epochs.status, ['built', 'failed'])),
  );
}

export const backfillKey = (claims: string) => `epoch:claims-backfill:${claims.toLowerCase()}`;

/**
 * Rows posted before `claims_address` existed get the current Claims address when that contract holds exactly their
 * root (read from the chain); the others stay null and are no longer listed. Runs once per Claims address; a chain
 * read failure throws and the next run retries.
 */
export async function backfillClaimsAddress(deps: Pick<PosterDeps, 'chain' | 'claims'>): Promise<number> {
  const claims = deps.claims.toLowerCase();
  const key = backfillKey(claims);
  const [done] = await dbRef.db.select().from(kv).where(eq(kv.key, key));
  if (done) return 0;
  const rows = await dbRef.db
    .select({ epoch: epochs.epoch, root: epochs.root })
    .from(epochs)
    .where(and(isNull(epochs.claimsAddress), inArray(epochs.status, ['posted', 'posting', 'vetoed'])));
  let matched = 0;
  for (const row of rows) {
    const onchain = await deps.chain.root(row.epoch);
    if (onchain.postedAt === 0n || onchain.root.toLowerCase() !== row.root.toLowerCase()) continue;
    await dbRef.db
      .update(epochs)
      .set({ claimsAddress: claims })
      .where(and(eq(epochs.epoch, row.epoch), isNull(epochs.claimsAddress)));
    matched++;
  }
  const value = { checked: rows.length, matched, at: new Date().toISOString() };
  await dbRef.db.insert(kv).values({ key, value }).onConflictDoNothing();
  if (rows.length > 0) logger.info({ claims, ...value }, 'epoch claims address backfilled');
  return matched;
}
