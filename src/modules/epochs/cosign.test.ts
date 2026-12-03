import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { type Address, decodeFunctionData, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { earningEvents, epochs, kv } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { addressOverrides } from '../../lib/contracts';
import { type Env, jsonError } from '../../lib/http';
import type { KeeperTxInput, KeeperTxResult } from '../../lib/keeper';
import { closeRedis, getRedis } from '../../lib/redis';
import { dbRef } from '../auth/constants';
import { latestClaimableEpoch } from '../claims/service';
import { buildEpoch } from './builder';
import { backfillClaimsAddress, backfillKey } from './claims-scope';
import {
  COSIGN_ALERT_MS,
  cosignSettings,
  postRootCosignedAbi,
  postRootLegacyAbi,
  type RootApproval,
  rootApprovalTypedData,
} from './cosign';
import type { OnchainRoot, PosterChain, PosterDeps } from './poster';
import { postEpoch, postPending } from './poster';
import epochRoutes from './routes';
import { epochSettings, latestPostedEpoch, listEpochs } from './service';

let t: TestDb;
const addr = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
const A = addr();
const B = addr();
const NODE = '00000000-0000-4000-8000-000000000001';
const S = 3600;
const NOW = new Date((101 * S + 600) * 1000);
const inHour = (h: number, min = 10) => new Date((h * S + min * 60) * 1000);
const CHAIN_ID = 99901;
const CLAIMS = '0x00000000000000000000000000000000000000c1' as Address;
const OLD_CLAIMS = '0x00000000000000000000000000000000000000c0' as Address;
const cosignerKey = generatePrivateKey();
const COSIGNER = privateKeyToAccount(cosignerKey);
const ROOT = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

const saved = { ...cosignSettings };
const savedClaims = addressOverrides.claims;
const hadClaims = 'claims' in addressOverrides;

beforeAll(async () => {
  t = await setupTestDb();
  dbRef.db = t.db;
});
afterAll(async () => {
  Object.assign(cosignSettings, saved);
  if (hadClaims) addressOverrides.claims = savedClaims;
  else delete addressOverrides.claims;
  await t.close();
  await closeRedis();
});
beforeEach(async () => {
  await t.reset();
  epochSettings.treesDir = mkdtempSync(join(tmpdir(), 'trees-'));
  cosignSettings.address = COSIGNER.address.toLowerCase() as Address;
  cosignSettings.chainId = CHAIN_ID;
  addressOverrides.claims = CLAIMS;
  const limited = await getRedis().keys('rl:epoch_cosign_ip:*');
  if (limited.length > 0) await getRedis().del(...limited);
});
afterEach(() => {
  alertSettings.url = '';
});

const ev = (owner: string, ts: Date, usdcMicros: bigint) =>
  ({ ts, nodeId: NODE, owner, kind: 'job', usdcMicros }) as typeof earningEvents.$inferInsert;

async function built() {
  await t.db.insert(earningEvents).values([ev(A, inHour(100), 700n), ev(B, inHour(100), 300n)]);
  const r = await buildEpoch(100n, { now: NOW });
  if (r.kind !== 'built') throw new Error('not built');
  return { epoch: r.epoch, root: r.root as Hex, totalEarned: r.totalEarned };
}

const sign = (msg: RootApproval, over: { claims?: Address; chainId?: number; key?: Hex } = {}) =>
  privateKeyToAccount(over.key ?? cosignerKey).signTypedData(
    rootApprovalTypedData(over.claims ?? CLAIMS, over.chainId ?? CHAIN_ID, msg),
  );

const app = () => {
  const a = new Hono<Env>();
  a.onError(jsonError);
  epochRoutes(a);
  return a;
};
const postSig = (epoch: bigint | string, signature: string) =>
  app().request(`/v1/epochs/${epoch}/cosignature`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ signature }),
  });

function mkChain(over: Partial<PosterChain> = {}) {
  const roots = new Map<bigint, OnchainRoot>();
  const chain: PosterChain = {
    maxPostedEpoch: async () => 0n,
    lastEpoch: async () => 0n,
    root: async (e) => roots.get(e) ?? { root: ROOT(0), totalEarned: 0n, postedAt: 0n },
    maxEpochIncrease: async () => 5_000_000_000n,
    poolBalance: async () => 10_000_000_000n,
    totalClaimed: async () => 0n,
    keeperNative: async () => 10n ** 18n,
    receiptStatus: async () => null,
    cosigner: async () => COSIGNER.address,
    ...over,
  };
  return { chain, roots };
}
/** `cosigner` null = legacy deps (no cosigner). */
function mkDeps(chain: PosterChain, cosigner: Address | null = COSIGNER.address, now = NOW) {
  const sent: KeeperTxInput[] = [];
  const deps: PosterDeps = {
    chain,
    claims: CLAIMS,
    criticalNativeWei: 1000n,
    now: () => now,
    cosigner: cosigner ?? undefined,
    chainId: CHAIN_ID,
    send: async (i): Promise<KeeperTxResult> => {
      sent.push(i);
      return { hash: ROOT(0xabc), status: 'success', gasUsed: 90_000n, effectiveGasPrice: 1n };
    },
  };
  return { deps, sent };
}
const row = async (epoch = 100n) => (await t.db.select().from(epochs).where(eq(epochs.epoch, epoch)))[0];

describe('GET /v1/epochs/pending-approval', () => {
  test('404 when nothing is built, and when cosigning is off', async () => {
    expect((await app().request('/v1/epochs/pending-approval')).status).toBe(404);
    await built();
    cosignSettings.address = undefined;
    expect((await app().request('/v1/epochs/pending-approval')).status).toBe(404);
  });

  test('serves the unposted epoch with every leaf; gone once cosigned', async () => {
    // a previous epoch posted on the current Claims
    await t.db.insert(epochs).values({
      epoch: 90n,
      root: ROOT(9),
      totalEarnedUsdcMicros: 1n,
      owners: 1,
      treePath: '90.json',
      status: 'posted',
      claimsAddress: CLAIMS,
    });
    const b = await built();
    const res = await app().request('/v1/epochs/pending-approval');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const j = (await res.json()) as Record<string, unknown>;
    expect(j).toEqual({
      chainId: CHAIN_ID,
      claims: CLAIMS,
      epoch: 100,
      root: b.root,
      totalEarned: '1000',
      previousEpoch: 90,
      leaves: [
        { owner: A, cumulative: '700' },
        { owner: B, cumulative: '300' },
      ].sort((x, y) => (x.owner < y.owner ? -1 : 1)),
    });
    expect((await postSig(100n, await sign(b))).status).toBe(200);
    expect((await app().request('/v1/epochs/pending-approval')).status).toBe(404);
  });
});

describe('POST /v1/epochs/:epoch/cosignature', () => {
  test('stores the cosigner approval of the stored root', async () => {
    const b = await built();
    const sig = await sign(b);
    const res = await postSig(100n, sig);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ epoch: 100, stored: true });
    expect((await row())?.cosignature).toBe(sig.toLowerCase());
  });

  test('rejects a wrong signer, epoch, root, total, Claims address or chain', async () => {
    const b = await built();
    const bad = [
      await sign(b, { key: generatePrivateKey() }),
      await sign({ ...b, epoch: 101n }),
      await sign({ ...b, root: ROOT(1) }),
      await sign({ ...b, totalEarned: 0n }),
      await sign(b, { claims: OLD_CLAIMS }),
      await sign(b, { chainId: 1 }),
    ];
    for (const sig of bad) expect((await postSig(100n, sig)).status).toBe(400);
    // a valid signature for epoch 100 does not apply to another epoch
    expect((await postSig(101n, await sign(b))).status).toBe(400);
    expect((await postSig(100n, '0x1234')).status).toBe(400);
    expect((await postSig('abc', await sign(b))).status).toBe(400);
    expect((await row())?.cosignature).toBeNull();
  });

  test('is rate limited per IP', async () => {
    const b = await built();
    const sig = await sign({ ...b, root: ROOT(1) });
    for (let i = 0; i < 30; i++) expect((await postSig(100n, sig)).status).toBe(400);
    expect((await postSig(100n, sig)).status).toBe(429);
  });

  test('404 when cosigning is off', async () => {
    const b = await built();
    cosignSettings.address = undefined;
    expect((await postSig(100n, await sign(b))).status).toBe(404);
  });
});

describe('poster with a cosigner', () => {
  test('waits without a cosignature: nothing sent, status unchanged', async () => {
    await built();
    const { deps, sent } = mkDeps(mkChain().chain);
    expect(await postPending(deps)).toEqual({ kind: 'noop', reason: 'awaiting cosignature' });
    expect(sent).toHaveLength(0);
    expect((await row())?.status).toBe('built');
  });

  test('alerts once the wait passes 30 minutes', async () => {
    await built();
    await getRedis().del('alert:webhook:epoch:100:cosignature');
    const calls: string[] = [];
    alertSettings.url = 'http://alerts.test/hook';
    const savedFetch = alertSettings.fetch;
    alertSettings.fetch = async (_u, init) => {
      calls.push(String(init.body));
      return new Response('ok');
    };
    try {
      await postEpoch(100n, mkDeps(mkChain().chain).deps);
      expect(calls).toHaveLength(0);
      await postEpoch(
        100n,
        mkDeps(mkChain().chain, COSIGNER.address, new Date(NOW.getTime() + COSIGN_ALERT_MS + 1)).deps,
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('no cosignature');
    } finally {
      alertSettings.fetch = savedFetch;
      await getRedis().del('alert:webhook:epoch:100:cosignature');
    }
  });

  test('posts the 4-argument postRoot with the stored cosignature and records the Claims address', async () => {
    const b = await built();
    const sig = await sign(b);
    expect((await postSig(100n, sig)).status).toBe(200);
    const { deps, sent } = mkDeps(mkChain().chain);
    expect((await postPending(deps)).kind).toBe('posted');
    expect(sent).toHaveLength(1);
    const call = decodeFunctionData({ abi: postRootCosignedAbi, data: sent[0]?.data as Hex });
    expect(call.functionName).toBe('postRoot');
    expect(call.args).toEqual([100n, b.root, 1000n, sig.toLowerCase() as Hex]);
    const r = await row();
    expect(r?.status).toBe('posted');
    expect(r?.claimsAddress).toBe(CLAIMS);
  });

  test('a stored cosignature that no longer matches the config is cleared, nothing sent', async () => {
    const b = await built();
    await t.db.update(epochs).set({ cosignature: (await sign(b, { claims: OLD_CLAIMS })).toLowerCase() });
    const { deps, sent } = mkDeps(mkChain().chain);
    expect((await postPending(deps)).kind).toBe('noop');
    expect(sent).toHaveLength(0);
    expect((await row())?.cosignature).toBeNull();
  });

  test('a contract naming another cosigner fails the precheck, nothing sent', async () => {
    const b = await built();
    expect((await postSig(100n, await sign(b))).status).toBe(200);
    const { deps, sent } = mkDeps(mkChain({ cosigner: async () => addr() }).chain);
    const out = await postPending(deps);
    expect(out.kind).toBe('failed');
    expect((out as { reason: string }).reason).toContain('cosigner mismatch');
    expect(sent).toHaveLength(0);
  });
});

describe('legacy poster (COSIGNER_ADDRESS empty)', () => {
  test('posts the 3-argument postRoot without waiting', async () => {
    const b = await built();
    cosignSettings.address = undefined;
    const { deps, sent } = mkDeps(mkChain().chain, null);
    expect((await postPending(deps)).kind).toBe('posted');
    const call = decodeFunctionData({ abi: postRootLegacyAbi, data: sent[0]?.data as Hex });
    expect(call.args).toEqual([100n, b.root, 1000n]);
    expect(sent[0]?.data?.length).toBe(2 + 8 + 3 * 64);
    expect((await row())?.claimsAddress).toBe(CLAIMS);
  });
});

describe('epochs per Claims address', () => {
  const ins = (epoch: bigint, status: string, claimsAddress: string | null, postedAt: Date | null = NOW) =>
    t.db.insert(epochs).values({
      epoch,
      root: ROOT(Number(epoch)),
      totalEarnedUsdcMicros: epoch,
      owners: 1,
      treePath: `${epoch}.json`,
      status,
      claimsAddress,
      postedAt,
    });

  test('lists and serves only the current Claims epochs (plus unposted ones)', async () => {
    await ins(10n, 'posted', OLD_CLAIMS);
    await ins(11n, 'posted', null); // posted before the column existed, not on the current Claims
    await ins(12n, 'vetoed', null);
    await ins(20n, 'posted', CLAIMS);
    await ins(21n, 'built', null, null);
    const { items } = await listEpochs({ limit: 10 });
    expect(items.map((i) => i.epoch)).toEqual([21, 20]);
    expect((await latestPostedEpoch())?.epoch).toBe(20n);
    const late = new Date(NOW.getTime() + 365 * 24 * 3600_000);
    expect((await latestClaimableEpoch(late))?.epoch).toBe(20n);
  });

  test('without a configured Claims address nothing is filtered', async () => {
    await ins(10n, 'posted', OLD_CLAIMS);
    await ins(11n, 'posted', null);
    delete addressOverrides.claims;
    const saved = Object.getOwnPropertyDescriptor(addressOverrides, 'claims');
    addressOverrides.claims = undefined;
    expect((await listEpochs({ limit: 10 })).items.map((i) => i.epoch)).toEqual([11, 10]);
    if (saved) Object.defineProperty(addressOverrides, 'claims', saved);
  });

  test('backfill: legacy rows whose root is on the current Claims get its address, once', async () => {
    await ins(11n, 'posted', null);
    await ins(12n, 'posted', null);
    const { chain, roots } = mkChain();
    roots.set(12n, { root: ROOT(12), totalEarned: 12n, postedAt: 5n });
    roots.set(11n, { root: ROOT(99), totalEarned: 11n, postedAt: 5n }); // different root: not ours
    expect(await backfillClaimsAddress({ chain, claims: CLAIMS })).toBe(1);
    expect((await row(12n))?.claimsAddress).toBe(CLAIMS);
    expect((await row(11n))?.claimsAddress).toBeNull();
    expect((await listEpochs({ limit: 10 })).items.map((i) => i.epoch)).toEqual([12]);
    const [done] = await t.db
      .select()
      .from(kv)
      .where(eq(kv.key, backfillKey(CLAIMS)));
    expect(done).toBeDefined();
    let reads = 0;
    const counted = {
      ...chain,
      root: async (e: bigint) => {
        reads++;
        return chain.root(e);
      },
    };
    expect(await backfillClaimsAddress({ chain: counted, claims: CLAIMS })).toBe(0);
    expect(reads).toBe(0);
  });
});
