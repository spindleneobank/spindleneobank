/**
 * Regression test for audit finding M-2 (PoC chain/zz_poc_cap): once unposted earnings exceeded
 * maxEpochIncrease every later epoch was over the cap too, and payouts froze for good.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { decodeFunctionData, type Hex } from 'viem';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { auditLog, earningEvents, epochs } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { closeRedis, getRedis } from '../../lib/redis';
import { dbRef } from '../auth/constants';
import { buildEpoch } from './builder';
import { postRootCosignedAbi, postRootLegacyAbi } from './cosign';
import { ATTEMPT_KEY, LOCK_KEY, runEpochOnce } from './jobs';
import { buildHeadroom, checkLatestRoot, type OnchainRoot, type PosterDeps, postPending } from './poster';
import { epochSettings } from './service';

/** The poster sends the legacy 3-arg postRoot when no cosigner is configured; the generated ABI only has the 4-arg one. */
const postRootAbis = [...postRootLegacyAbi, ...postRootCosignedAbi];

let t: TestDb;
const S = 3600;
const A = '0x00000000000000000000000000000000000000aa';
const B = '0x00000000000000000000000000000000000000bb';
const NODE = '00000000-0000-4000-8000-000000000001';
const USDC = 1_000_000n;
const CAP = 5_000n * USDC; // Deploy.s.sol default
/** The closed hour `h` is built at minute 10 of hour h + 1. */
const at = (h: number) => new Date((h * S + 600) * 1000);

/** A chain that enforces the cap like SpindleClaims.postRoot. */
let posted: Map<bigint, OnchainRoot>;
let lastEpoch: bigint;
let sent: bigint[];
const deps = (): PosterDeps => ({
  claims: '0x0000000000000000000000000000000000000c1a',
  criticalNativeWei: 0n,
  now: () => new Date(),
  send: async ({ data }) => {
    const { args } = decodeFunctionData({ abi: postRootAbis, data: data as Hex });
    const [epoch, root, total] = args as readonly [bigint, Hex, bigint];
    const prev = posted.get(lastEpoch)?.totalEarned ?? 0n;
    if (total - prev > CAP) throw new Error('chain would revert: over cap');
    posted.set(epoch, { root, totalEarned: total, postedAt: 1n });
    lastEpoch = epoch;
    sent.push(total);
    return { hash: '0x01' as Hex, status: 'success', gasUsed: 1n, effectiveGasPrice: 1n };
  },
  chain: {
    maxPostedEpoch: async () => lastEpoch,
    lastEpoch: async () => lastEpoch,
    root: async (e) => posted.get(e) ?? { root: '0x00' as Hex, totalEarned: 0n, postedAt: 0n },
    maxEpochIncrease: async () => CAP,
    poolBalance: async () => 10n ** 15n,
    totalClaimed: async () => 0n,
    keeperNative: async () => 10n ** 18n,
    receiptStatus: async () => null,
  },
});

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
  await getRedis().del(LOCK_KEY);
  epochSettings.treesDir = mkdtempSync(join(tmpdir(), 'trees-'));
  posted = new Map();
  lastEpoch = 0n;
  sent = [];
});

const earn = (h: number, micros: bigint, owner = A) =>
  t.db.insert(earningEvents).values({ ts: at(h - 1), nodeId: NODE, owner, kind: 'job', usdcMicros: micros });

test('control: under the cap the epoch posts in one go', async () => {
  await earn(100, 4_000n * USDC);
  await runEpochOnce(at(100), deps());
  expect(sent).toEqual([4_000n * USDC]);
});

test('M-2: a backlog over the cap converges in steps, with every step accepted by the chain', async () => {
  await earn(100, 12_001n * USDC);
  for (let h = 100; h < 104; h++) await runEpochOnce(at(h), deps());
  expect(sent).toEqual([5_000n * USDC, 10_000n * USDC, 12_001n * USDC]);
});

test('M-2: growth while stepping is paid too, and owners all get paid in the end', async () => {
  await earn(100, 7_000n * USDC, A);
  await earn(100, 2_000n * USDC, B);
  for (let h = 101; h < 105; h++) {
    await earn(h, 1_000n * USDC, B);
    await runEpochOnce(at(h - 1), deps());
  }
  await runEpochOnce(at(104), deps());
  await runEpochOnce(at(105), deps());
  expect(sent.at(-1)).toBe(13_000n * USDC);
  for (let i = 1; i < sent.length; i++) {
    expect((sent[i] as bigint) - (sent[i - 1] as bigint)).toBeLessThanOrEqual(CAP);
  }
});

test('M-2: the PoC state (an oversized epoch that already failed) recovers', async () => {
  await earn(100, 5_001n * USDC);
  await buildEpoch(100n, { now: at(100) });
  const failed = await postPending(deps());
  expect(failed.kind === 'failed' && failed.reason).toContain('maxEpochIncrease');
  for (let h = 101; h < 104; h++) await runEpochOnce(at(h), deps());
  expect(sent).toEqual([5_000n * USDC, 5_001n * USDC]);
  const [old] = await t.db.select().from(epochs).where(eq(epochs.epoch, 100n));
  expect(old?.status).toBe('vetoed');
  const logs = await t.db.select().from(auditLog).where(eq(auditLog.action, 'epoch.retired'));
  expect(logs).toHaveLength(1);
});

test('headroom counts built but unposted epochs, so roots behind a blocked post still fit', async () => {
  await earn(100, 3_000n * USDC);
  await buildEpoch(100n, { now: at(100) }); // built, not posted (say, keeper out of gas)
  // limit is 0 + 5000; the unposted base already uses 3000 of it
  expect(await buildHeadroom(deps())).toBe(2_000n * USDC);
});

test('no room left: nothing is built, and the pending root is what gets retried', async () => {
  await earn(100, 5_000n * USDC);
  await buildEpoch(100n, { now: at(100) });
  await earn(101, 10n * USDC);
  expect(await buildHeadroom(deps())).toBe(0n);
  const r = await buildEpoch(101n, { now: at(101), maxIncrease: 0n });
  expect(r).toEqual({ kind: 'skipped', reason: 'unchanged' });
  await postPending(deps());
  expect(sent).toEqual([5_000n * USDC]);
});

test('a chain read failure builds nothing and retries the next minute', async () => {
  const d = deps();
  d.chain.maxEpochIncrease = async () => {
    throw new Error('rpc down');
  };
  await earn(100, 10n * USDC);
  const out = await runEpochOnce(at(100), d);
  expect(out.build).toBeUndefined();
  expect(await t.db.select().from(epochs)).toHaveLength(0);
  const kvRows = await t.sql`select 1 from kv where key = ${ATTEMPT_KEY}`;
  expect(kvRows).toHaveLength(0);
});

test('two vetoes in one hour: the next number waits for its hour instead of reverting with EpochInFuture', async () => {
  let current = 0n;
  const d = deps();
  const send = d.send;
  d.send = async (input) => {
    const { args } = decodeFunctionData({ abi: postRootAbis, data: input.data as Hex });
    if ((args?.[0] ?? 0n) > current) throw new Error('chain would revert: EpochInFuture');
    return send(input);
  };
  const run = (when: Date) => {
    current = BigInt(Math.floor(when.getTime() / 1000 / S));
    return runEpochOnce(when, d);
  };
  const veto = (e: bigint) => t.db.update(epochs).set({ status: 'vetoed' }).where(eq(epochs.epoch, e));
  await earn(100, 10n * USDC);
  expect((await run(at(100))).build).toBe('built'); // hour 100 builds the closed hour 99
  await veto(99n);
  expect((await run(at(100))).build).toBe('built'); // rebuilt as 100, the current hour
  await veto(100n);
  expect((await run(at(100))).build).toBe('skipped:epoch-not-started'); // 101 has not started
  expect(sent).toHaveLength(2);
  const next = await run(at(101)); // hour 101: 101 is the current hour
  expect(next.build).toBe('built');
  expect(next.post?.kind).toBe('posted');
  expect(sent).toHaveLength(3);
  expect([...posted.keys()]).toEqual([99n, 100n, 101n]);
});

describe('D: veto watch', () => {
  const sent: string[] = [];
  const saved = { ...alertSettings };
  const watch = (lastRoot: string) =>
    checkLatestRoot({
      chain: {
        lastEpoch: async () => 9n,
        root: async () => ({ root: lastRoot as `0x${string}`, totalEarned: 1n, postedAt: 1n }),
      },
    } as never);
  beforeEach(() => {
    sent.length = 0;
    alertSettings.url = 'https://hooks.test/x';
    alertSettings.telegramToken = '';
    alertSettings.fetch = async (_u, init) => {
      sent.push(String(init.body));
      return new Response('ok');
    };
  });
  afterEach(() => Object.assign(alertSettings, saved));

  test('a root the database did not build raises a critical alert', async () => {
    const bad = `0x${'a'.repeat(64)}`;
    await getRedis().del(`alert:webhook:root-mismatch:9:${bad}`);
    expect(await watch(bad)).toBe('mismatch');
    expect(sent[0]).toContain('veto it now');
    expect(sent[0]).toContain('[spindle critical]');
  });

  test('a second bad root for the same epoch is not deduped away', async () => {
    const first = `0x${'c'.repeat(64)}`;
    const second = `0x${'d'.repeat(64)}`;
    for (const r of [first, second]) await getRedis().del(`alert:webhook:root-mismatch:9:${r}`);
    expect(await watch(first)).toBe('mismatch');
    expect(await watch(first)).toBe('mismatch');
    expect(await watch(second)).toBe('mismatch');
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain(second);
  });

  test('the root we built is fine', async () => {
    const root = `0x${'b'.repeat(64)}`;
    await t.db
      .insert(epochs)
      .values({ epoch: 9n, root, totalEarnedUsdcMicros: 1n, owners: 1, treePath: 'x', status: 'posted' });
    expect(await watch(root.toUpperCase().replace('0X', '0x'))).toBe('ok');
    expect(sent).toHaveLength(0);
  });
});
