/**
 * Regression test for audit finding L-4: two concurrent runs of `reverseUnpaidEarnings` could both pass the
 * `not exists` check and write two `x402_reversal` rows for one earning, reversing it twice.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { buyers, earningEvents, jobs, x402Payments } from '../../db/schema';
import { closeRedis } from '../../lib/redis';
import { dbRef } from '../auth/constants';
import { reverseUnpaidEarnings } from './x402-earnings';

let t: TestDb;
const addr = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const OWNER = addr();
const NODE = crypto.randomUUID();
const AT = new Date('2026-11-30T10:00:00Z');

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
});

/** A served x402 job whose payment failed, with the earning written at receipt time. */
async function failedEarning(micros: bigint): Promise<string> {
  const payer = addr();
  const [b] = await t.db.insert(buyers).values({ address: payer }).returning();
  const [p] = await t.db
    .insert(x402Payments)
    .values({
      payer,
      paymentId: `0x${crypto.randomUUID().replaceAll('-', '').padEnd(64, '0')}`,
      scheme: 'exact',
      capMicros: micros,
      status: 'failed',
    })
    .returning();
  const jobId = crypto.randomUUID();
  await t.db.insert(jobs).values({
    id: jobId,
    buyerId: b?.id as string,
    lane: 'open',
    model: 'm',
    kind: 'chat',
    unitKind: 'tokens_1m',
    payMode: 'x402',
    x402PaymentId: p?.id as string,
    status: 'completed',
  });
  await t.db
    .insert(earningEvents)
    .values({ ts: AT, nodeId: NODE, owner: OWNER, jobId, kind: 'job', usdcMicros: micros });
  return jobId;
}

const reversals = async () =>
  (await t.db.select().from(earningEvents)).filter((e) => e.kind === 'x402_reversal');

test('L-4: concurrent runs write exactly one reversal per earning', async () => {
  for (let i = 0; i < 5; i++) await failedEarning(700_000n);
  const counts = await Promise.all(Array.from({ length: 8 }, () => reverseUnpaidEarnings(t.db)));
  expect(counts.reduce((a, n) => a + n, 0)).toBe(5);
  const rows = await reversals();
  expect(rows).toHaveLength(5);
  expect(new Set(rows.map((r) => r.jobId)).size).toBe(5);
  const all = await t.db.select().from(earningEvents);
  expect(all.reduce((a, e) => a + e.usdcMicros, 0n)).toBe(0n);
});

test('L-4: a run racing an uncommitted one skips the row instead of duplicating or failing', async () => {
  await failedEarning(300_000n);
  let racing: Promise<number> | undefined;
  await t.db.transaction(async (tx) => {
    // the first run has written its reversal but not committed: the second cannot see it yet
    expect(await reverseUnpaidEarnings(tx)).toBe(1);
    racing = reverseUnpaidEarnings(t.db);
    await Bun.sleep(200);
  });
  expect(await racing).toBe(0);
  expect(await reversals()).toHaveLength(1);
});

test('L-4: the database refuses a second reversal for the same job', async () => {
  const jobId = await failedEarning(500_000n);
  expect(await reverseUnpaidEarnings(t.db)).toBe(1);
  expect(await reverseUnpaidEarnings(t.db)).toBe(0);
  const dup = async () =>
    t.db.insert(earningEvents).values({
      ts: AT,
      nodeId: NODE,
      owner: OWNER,
      jobId,
      kind: 'x402_reversal',
      usdcMicros: -500_000n,
    });
  // a reversal carries its earning's ts, so a second one for the job collides
  await expect(dup()).rejects.toThrow();
  expect(await reversals()).toHaveLength(1);
});
