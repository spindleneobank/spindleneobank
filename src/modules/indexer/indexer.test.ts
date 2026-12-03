import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import {
  type Abi,
  type Address,
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  type Hex,
  type Log,
  pad,
  toHex,
} from 'viem';
import type { TestDb } from '../../../test/db-setup';
import {
  auditLog,
  buyerBalances,
  buyerLedger,
  buyers,
  claims,
  epochs,
  nodes,
  users,
  x402Payments,
} from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { getRedis } from '../../lib/redis';
import { createRpcPool } from '../../lib/rpcPool';
import { BARRED_KEY } from '../x402/verify';
import { buyerAbis } from './abis';
import { readCursor, writeCursor } from './cursor';
import {
  type IndexerClient,
  type IndexerDeps,
  isRangeError,
  isRateLimitError,
  runIndexOnce,
} from './indexer';
import { readResync } from './pending';

const REG = '0x00000000000000000000000000000000000000a1' as Address;
const STK = '0x00000000000000000000000000000000000000a2' as Address;
const CLM = '0x00000000000000000000000000000000000000a3' as Address;
const VLT = '0x00000000000000000000000000000000000000a4' as Address;
const BUYER = getAddress('0x00000000000000000000000000000000000000b1');
const hash = (n: number, salt = 0) => pad(toHex(n * 1000 + salt), { size: 32 });

let t: TestDb;
beforeAll(async () => {
  // Own database: other test files truncate the shared spindle_test concurrently.
  const u = new URL(
    process.env.TEST_DATABASE_URL ?? 'postgres://spindle:spindle@127.0.0.1:7232/spindle_test_b6',
  );
  if (u.hostname === 'postgres') {
    u.hostname = '127.0.0.1';
    u.port = '7232';
  }
  process.env.TEST_DATABASE_URL = u.toString();
  const { setupTestDb } = await import('../../../test/db-setup');
  t = await setupTestDb();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

type Ev = {
  block: number;
  address: Address;
  name: string;
  args: Record<string, unknown>;
  tx?: number;
  idx?: number;
};

function encode(e: Ev): Log {
  const item = (buyerAbis as Abi).find((x) => x.type === 'event' && x.name === e.name);
  if (!item || item.type !== 'event') throw new Error(`no event ${e.name}`);
  const topics = encodeEventTopics({ abi: [item], eventName: e.name, args: e.args as never }) as Hex[];
  const nonIndexed = item.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => e.args[i.name as string]) as never);
  return {
    address: e.address,
    topics: topics as [Hex],
    data,
    blockNumber: BigInt(e.block),
    logIndex: e.idx ?? 0,
    transactionHash: hash(e.tx ?? e.block, 7),
    blockHash: hash(e.block),
    transactionIndex: 0,
    removed: false,
  } as Log;
}

function mockClient(opts: { head: number; events: Ev[]; hashSalt?: () => number; maxRange?: number }) {
  const calls: Array<[number, number]> = [];
  const state: {
    head: number;
    events: Ev[];
    salt: number;
    forkAt: number;
    maxRange: number;
    stakeOf?: (id: bigint, block: bigint) => Promise<{ active: bigint; pending: bigint }>;
  } = { head: opts.head, events: opts.events, salt: 0, forkAt: 0, maxRange: opts.maxRange ?? Infinity };
  const client: IndexerClient = {
    getBlockNumber: async () => BigInt(state.head),
    getBlock: async ({ blockNumber }) => ({
      number: blockNumber,
      hash: hash(Number(blockNumber), Number(blockNumber) >= state.forkAt ? state.salt : 0),
      timestamp: 1_700_000_000n + blockNumber,
    }),
    getLogs: async ({ fromBlock, toBlock }) => {
      calls.push([Number(fromBlock), Number(toBlock)]);
      if (Number(toBlock - fromBlock) + 1 > state.maxRange) throw new Error('query exceeds max block range');
      return state.events
        .filter((e) => e.block >= fromBlock && e.block <= toBlock)
        .map(encode)
        .sort((a, b) => Number(a.blockNumber! - b.blockNumber!) || a.logIndex! - b.logIndex!);
    },
    readStake: async (id, block) => {
      if (state.stakeOf) return state.stakeOf(id, block);
      throw new Error('no state');
    },
  };
  return { client, calls, state };
}

function fakeRedis() {
  const held = new Map<string, string>();
  const published: string[] = [];
  return {
    published,
    held,
    set: (async (k: string, v: string, ..._r: unknown[]) => {
      if (held.has(k)) return null;
      held.set(k, v);
      return 'OK';
    }) as never,
    eval: (async (script: string, _n: number, k: string, v: string) => {
      if (script.includes('pexpire')) return held.get(k) === v ? 1 : 0;
      if (held.get(k) === v) held.delete(k);
      return 1;
    }) as never,
    publish: (async (_c: string, m: string) => {
      published.push(m);
      return 1;
    }) as never,
  };
}

function deps(client: IndexerClient, redis = fakeRedis(), logChunk = 5000): IndexerDeps {
  const noop = () => undefined;
  return {
    client,
    db: t.db,
    redis,
    logger: { info: noop, warn: noop, error: noop } as never,
    addresses: [REG, STK, CLM, VLT],
    deployBlock: 100,
    confirmations: 12,
    logChunk,
  };
}

const deposit = (block: number, amount: bigint, idx = 0): Ev => ({
  block,
  idx,
  address: VLT,
  name: 'Deposited',
  args: { buyer: BUYER, payer: BUYER, amount, toClaims: 0n, toTreasury: 0n },
});

async function balance() {
  const [b] = await t.db.select().from(buyers).where(eq(buyers.address, BUYER.toLowerCase()));
  if (!b) return null;
  const [r] = await t.db.select().from(buyerBalances).where(eq(buyerBalances.buyerId, b.id));
  return r?.balanceUsdcMicros ?? null;
}

describe('indexer', () => {
  test('a stored cursor older than DEPLOY_BLOCK restarts at the deployment', async () => {
    await writeCursor(t.db, { lastSafeBlock: 40, recent: [] });
    expect((await readCursor(t.db, 100)).lastSafeBlock).toBe(99);
    await t.sql`delete from kv where key = 'indexer:cursor'`;
  });

  test('deposit credited once across a double run; lowercase address; cursor advances', async () => {
    const m = mockClient({ head: 130, events: [deposit(110, 5_000_000n)] });
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBe(5_000_000n);
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBe(5_000_000n);
    expect((await t.db.select().from(buyerLedger)).length).toBe(1);
    expect((await readCursor(t.db, 100)).lastSafeBlock).toBe(118);
    // force a re-scan of the same range: still no double credit
    await t.sql`delete from kv where key = 'indexer:cursor'`;
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBe(5_000_000n);
  });

  test('only blocks <= head - 12 applied', async () => {
    const m = mockClient({ head: 121, events: [deposit(110, 1n), deposit(110, 1n, 1), deposit(111, 7n)] });
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBeNull(); // safe = 109: blocks 110, 111 not yet confirmed
    m.state.head = 122; // safe = 110
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBe(2n);
  });

  test('lock prevents concurrent runs', async () => {
    const m = mockClient({ head: 130, events: [] });
    const r = fakeRedis();
    r.held.set('lock:indexer', 'other');
    expect((await runIndexOnce(deps(m.client, r))).skipped).toBe('locked');
    expect(m.calls.length).toBe(0);
  });

  test('chunk shrinking on range errors, terminates', async () => {
    const m = mockClient({ head: 1100, events: [deposit(120, 3n)], maxRange: 100 });
    await runIndexOnce(deps(m.client, fakeRedis(), 5000));
    expect(await balance()).toBe(3n);
    expect(m.calls[0]).toEqual([100, 1088]);
    expect(m.calls.some(([a, b]) => b - a + 1 <= 100)).toBe(true);
    await t.reset();
    const bad = mockClient({ head: 1100, events: [], maxRange: 5 });
    await expect(runIndexOnce(deps(bad.client, fakeRedis(), 640))).rejects.toThrow();
    expect(bad.calls.at(-1)).toEqual([100, 109]); // floor of 10 reached, then gives up
  });

  test('unrelated errors are not retried by shrinking', async () => {
    const m = mockClient({ head: 200, events: [] });
    m.client.getLogs = async () => {
      throw new Error('connection refused');
    };
    await expect(runIndexOnce(deps(m.client))).rejects.toThrow('connection refused');
  });

  test('failed chunk leaves no partial state (atomic with cursor)', async () => {
    const m = mockClient({ head: 130, events: [deposit(110, 9n)] });
    // an Epoch-less RootPosted is only a warning; force a failing statement instead via bad kv write
    const d = deps(m.client);
    const origGetBlock = m.client.getBlock;
    m.client.getBlock = async (a) => {
      if (a.blockNumber === 118n) throw new Error('boom');
      return origGetBlock(a);
    };
    await expect(runIndexOnce(d)).rejects.toThrow('boom');
    expect(await balance()).toBeNull();
    expect((await readCursor(t.db, 100)).lastSafeBlock).toBe(99);
  });

  test('reorg: hash mismatch reverses the deposit and re-applies the new chain', async () => {
    const m = mockClient({ head: 130, events: [deposit(110, 5n), deposit(112, 4n)] });
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBe(9n);
    // chain reorganised: block hashes differ, deposit at 112 vanished, new head further on
    m.state.salt = 1;
    m.state.forkAt = 111;
    m.state.events = [deposit(110, 5n)];
    m.state.head = 131;
    const res = await runIndexOnce(deps(m.client));
    expect(res.rolledBackTo).toBe(110);
    expect(await balance()).toBe(5n);
    expect((await t.db.select().from(buyerLedger)).length).toBe(1);
    const j = await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.event'));
    expect(j.length).toBe(1);
  });

  test('Claimed upsert and RootPosted/RootVetoed', async () => {
    await t.db.insert(epochs).values({
      epoch: 7n,
      root: hash(1),
      totalEarnedUsdcMicros: 10n,
      owners: 1,
      treePath: 'x',
      status: 'posting',
    });
    const owner = getAddress('0x00000000000000000000000000000000000000c1');
    const claimEv: Ev = {
      block: 112,
      address: CLM,
      name: 'Claimed',
      args: { owner, epoch: 7n, amount: 42n, claimedTotal: 42n },
    };
    // pre-existing submitted claim keyed by the same tx hash
    await t.db.insert(claims).values({
      owner: owner.toLowerCase(),
      epoch: 7n,
      amountUsdcMicros: 42n,
      txHash: hash(112, 7),
      status: 'submitted',
    });
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 110,
          address: CLM,
          name: 'RootPosted',
          args: { epoch: 7n, root: hash(1), totalEarned: 10n },
        },
        claimEv,
        { block: 113, address: CLM, name: 'RootVetoed', args: { epoch: 7n } },
      ],
    });
    await runIndexOnce(deps(m.client));
    await t.sql`delete from kv where key = 'indexer:cursor'`;
    await runIndexOnce(deps(m.client));
    const cl = await t.db.select().from(claims);
    expect(cl.length).toBe(1);
    expect(cl[0]?.status).toBe('confirmed');
    expect(cl[0]?.blockNumber).toBe(112n);
    const [e] = await t.db.select().from(epochs);
    expect(e?.status).toBe('vetoed');
    expect(e?.txHash).toBe(hash(110, 7));
    expect(e?.postedAt?.getTime()).toBe((1_700_000_000 + 110) * 1000);
  });

  describe('a root the database did not build raises a critical alert (audit L-1)', () => {
    const sent: string[] = [];
    const saved = { ...alertSettings };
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
    const rootPosted = (epoch: bigint, root: Hex): Ev => ({
      block: 110,
      address: CLM,
      name: 'RootPosted',
      args: { epoch, root, totalEarned: 10n },
    });
    // fire-and-forget inside the indexer transaction
    const settle = async (n: number) => {
      for (let i = 0; i < 50 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 10));
    };

    test('a different root for a known epoch: alert, audit row, epoch not marked posted', async () => {
      const epoch = BigInt(800_000 + Math.floor(Math.random() * 100_000));
      await t.db.insert(epochs).values({
        epoch,
        root: hash(1),
        totalEarnedUsdcMicros: 10n,
        owners: 1,
        treePath: 'x',
        status: 'posting',
      });
      const bad = hash(2);
      await runIndexOnce(deps(mockClient({ head: 140, events: [rootPosted(epoch, bad)] }).client));
      await settle(1);
      expect(sent).toHaveLength(1);
      const body = JSON.parse(sent[0] as string).text as string;
      expect(body).toContain('[spindle critical]');
      expect(body).toContain('veto it now');
      expect(body).toContain(bad);
      const [row] = await t.db.select().from(epochs).where(eq(epochs.epoch, epoch));
      expect(row?.status).toBe('posting');
      const audit = await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.root_mismatch'));
      expect(audit).toHaveLength(1);
    });

    test('a root for an epoch the database never built: alert', async () => {
      const epoch = BigInt(900_000 + Math.floor(Math.random() * 100_000));
      await runIndexOnce(deps(mockClient({ head: 140, events: [rootPosted(epoch, hash(3))] }).client));
      await settle(1);
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0] as string).text).toContain('never built');
      const audit = await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.unknown_epoch'));
      expect(audit).toHaveLength(1);
    });

    test('the root we built does not alert', async () => {
      const epoch = BigInt(700_000 + Math.floor(Math.random() * 100_000));
      await t.db.insert(epochs).values({
        epoch,
        root: hash(4),
        totalEarnedUsdcMicros: 10n,
        owners: 1,
        treePath: 'x',
        status: 'posting',
      });
      await runIndexOnce(deps(mockClient({ head: 140, events: [rootPosted(epoch, hash(4))] }).client));
      await new Promise((r) => setTimeout(r, 50));
      expect(sent).toHaveLength(0);
      const [row] = await t.db.select().from(epochs).where(eq(epochs.epoch, epoch));
      expect(row?.status).toBe('posted');
    });
  });

  test('Settled / SettleFailed update x402_payments', async () => {
    const mk = (id: Hex) =>
      t.db
        .insert(x402Payments)
        .values({ paymentId: id, payer: BUYER.toLowerCase(), scheme: 'exact', status: 'settling' });
    await mk(hash(1));
    await mk(hash(2));
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 110,
          address: VLT,
          name: 'Settled',
          args: { paymentId: hash(1), payer: BUYER, used: 99n, surcharge: 1n },
        },
        {
          block: 111,
          address: VLT,
          name: 'SettleFailed',
          args: { paymentId: hash(2), payer: BUYER, reason: '0xdeadbeef' },
        },
      ],
    });
    await runIndexOnce(deps(m.client));
    const rows = await t.db.select().from(x402Payments);
    const a = rows.find((r) => r.paymentId === hash(1));
    const b = rows.find((r) => r.paymentId === hash(2));
    expect(a?.status).toBe('settled');
    expect(a?.usedMicros).toBe(99n);
    expect(a?.settleTx).toBe(hash(110, 7));
    expect(b?.status).toBe('failed');
    expect(b?.failReason).toBe('0xdeadbeef');
    expect(await getRedis().sismember(BARRED_KEY, BUYER.toLowerCase())).toBe(1);
  });

  test('SettleFailed never overwrites a settled payment', async () => {
    await getRedis().del(BARRED_KEY);
    await t.db
      .insert(x402Payments)
      .values({ paymentId: hash(3), payer: BUYER.toLowerCase(), scheme: 'exact', status: 'settling' });
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 110,
          address: VLT,
          name: 'Settled',
          args: { paymentId: hash(3), payer: BUYER, used: 5n, surcharge: 1n },
        },
        {
          block: 111,
          address: VLT,
          name: 'SettleFailed',
          args: { paymentId: hash(3), payer: BUYER, reason: '0xdeadbeef' },
        },
      ],
    });
    await runIndexOnce(deps(m.client));
    const r = (await t.db.select().from(x402Payments)).find((x) => x.paymentId === hash(3));
    expect(r?.status).toBe('settled');
    expect(r?.failReason).toBeNull();
    expect(await getRedis().sismember(BARRED_KEY, BUYER.toLowerCase())).toBe(0);
    expect(r?.usedMicros).toBe(5n);
  });

  test('registration, stake deltas (read unavailable), eligibility events, unknown node warning', async () => {
    const [u] = await t.db
      .insert(users)
      .values({ address: '0x00000000000000000000000000000000000000d1' } as never)
      .returning();
    const key = getAddress('0x00000000000000000000000000000000000000e1');
    const [n] = await t.db
      .insert(nodes)
      .values({
        owner: '0x00000000000000000000000000000000000000d1',
        userId: u!.id,
        nodeKey: key.toLowerCase(),
        nodePubkey: 'pk',
        name: 'n',
        engine: 'ollama',
        gpuClass: 1,
        lane: 'open',
        status: 'offline',
      })
      .returning();
    const owner = getAddress('0x00000000000000000000000000000000000000d2');
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 110,
          address: REG,
          name: 'NodeRegistered',
          args: { nodeId: 5n, owner, nodeKey: key, gpuClass: 1, ccCapable: false, attestationRef: hash(0) },
        },
        { block: 111, address: STK, name: 'Staked', args: { nodeId: 5n, owner, amount: 1000n } },
        {
          block: 112,
          address: STK,
          name: 'UnstakeStarted',
          args: { nodeId: 5n, amount: 300n, unlockAt: 9n },
        },
        { block: 113, address: STK, name: 'Staked', args: { nodeId: 99n, owner, amount: 1n } },
        { block: 114, address: REG, name: 'IdentityLinked', args: { nodeId: 5n, agentId: 77n } },
      ],
    });
    const r = fakeRedis();
    await runIndexOnce(deps(m.client, r));
    const [row] = await t.db.select().from(nodes).where(eq(nodes.id, n!.id));
    expect(row?.registered).toBe(true);
    expect(row?.onchainId).toBe(5n);
    expect(row?.owner).toBe(owner.toLowerCase());
    expect(row?.stakeSpdl).toBe('700');
    expect(row?.stakePending).toBe('300');
    expect((row?.benchmark as { identity: string } | null)?.identity).toBe('77');
    expect(r.published.map((p) => JSON.parse(p))).toContainEqual({ type: 'eligibility', nodeId: n!.id });
    const warns = await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.unknown_node'));
    expect(warns.length).toBe(1);
  });

  test('reorg after NodeUpdated restores prior class/cc; warn rows above ancestor removed', async () => {
    const [u] = await t.db
      .insert(users)
      .values({ address: `0x${'d1'.padStart(40, '0')}` } as never)
      .returning();
    const key = getAddress(`0x${'e1'.padStart(40, '0')}`);
    const [n] = await t.db
      .insert(nodes)
      .values({
        owner: `0x${'d1'.padStart(40, '0')}`,
        userId: u?.id as string,
        nodeKey: key.toLowerCase(),
        nodePubkey: 'pk',
        name: 'n',
        engine: 'ollama',
        gpuClass: 1,
        lane: 'open',
        status: 'offline',
        onchainId: 5n,
        registered: true,
      })
      .returning();
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 112,
          address: REG,
          name: 'NodeUpdated',
          args: { nodeId: 5n, gpuClass: 3, ccCapable: true, attestationRef: hash(0) },
        },
        { block: 113, address: STK, name: 'Staked', args: { nodeId: 77n, owner: BUYER, amount: 1n } },
      ],
    });
    await runIndexOnce(deps(m.client));
    const get = async () =>
      (
        await t.db
          .select()
          .from(nodes)
          .where(eq(nodes.id, n?.id as string))
      )[0];
    expect((await get())?.gpuClass).toBe(3);
    expect((await get())?.ccCapable).toBe(true);
    m.state.salt = 1;
    m.state.forkAt = 111;
    m.state.events = [];
    await runIndexOnce(deps(m.client));
    expect((await get())?.gpuClass).toBe(1);
    expect((await get())?.ccCapable).toBe(false);
    const warns = await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.unknown_node'));
    expect(warns.length).toBe(0);
  });

  test('reorg after Settled restores status, used_micros, settle_tx; Claimed restores pre-existing row', async () => {
    await t.db.insert(x402Payments).values({
      paymentId: hash(1),
      payer: BUYER.toLowerCase(),
      scheme: 'exact',
      status: 'settling',
      usedMicros: 5n,
    });
    const owner = getAddress(`0x${'c1'.padStart(40, '0')}`);
    await t.db.insert(claims).values({
      owner: owner.toLowerCase(),
      epoch: 7n,
      amountUsdcMicros: 42n,
      txHash: hash(113, 7),
      status: 'submitted',
    });
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 112,
          address: VLT,
          name: 'Settled',
          args: { paymentId: hash(1), payer: BUYER, used: 99n, surcharge: 1n },
        },
        {
          block: 113,
          address: CLM,
          name: 'Claimed',
          args: { owner, epoch: 7n, amount: 42n, claimedTotal: 42n },
        },
      ],
    });
    await runIndexOnce(deps(m.client));
    m.state.salt = 1;
    m.state.forkAt = 111;
    m.state.events = [];
    await runIndexOnce(deps(m.client));
    const [p] = await t.db.select().from(x402Payments);
    expect(p?.status).toBe('settling');
    expect(p?.usedMicros).toBe(5n);
    expect(p?.settleTx).toBeNull();
    expect(p?.closedAt).toBeNull();
    const [c] = await t.db.select().from(claims);
    expect(c?.status).toBe('submitted');
    expect(c?.blockNumber).toBeNull();
  });

  test('stake rollback: failed re-read flags resync, keeps journal, retries on later runs', async () => {
    const [u] = await t.db
      .insert(users)
      .values({ address: `0x${'d1'.padStart(40, '0')}` } as never)
      .returning();
    const [n] = await t.db
      .insert(nodes)
      .values({
        owner: `0x${'d1'.padStart(40, '0')}`,
        userId: u?.id as string,
        nodeKey: `0x${'e1'.padStart(40, '0')}`,
        nodePubkey: 'pk',
        name: 'n',
        engine: 'ollama',
        gpuClass: 1,
        lane: 'open',
        status: 'offline',
        onchainId: 5n,
        registered: true,
      })
      .returning();
    const m = mockClient({
      head: 140,
      events: [
        { block: 112, address: STK, name: 'Staked', args: { nodeId: 5n, owner: BUYER, amount: 1000n } },
      ],
    });
    m.state.stakeOf = async () => ({ active: 1000n, pending: 0n });
    await runIndexOnce(deps(m.client));
    m.state.salt = 1;
    m.state.forkAt = 111;
    m.state.events = [];
    m.state.stakeOf = async () => {
      throw new Error('historical state unavailable');
    };
    await runIndexOnce(deps(m.client));
    expect(await readResync(t.db)).toEqual(['5']);
    const rows = await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.event'));
    expect(rows.length).toBe(1); // journal row kept
    // still failing: run is skipped, nothing silently wrong
    expect((await runIndexOnce(deps(m.client))).skipped).toBe('stake_resync');
    m.state.stakeOf = async () => ({ active: 0n, pending: 0n });
    await runIndexOnce(deps(m.client));
    expect(await readResync(t.db)).toEqual([]);
    const [row] = await t.db
      .select()
      .from(nodes)
      .where(eq(nodes.id, n?.id as string));
    expect(row?.stakeSpdl).toBe('0');
    expect((await t.db.select().from(auditLog).where(eq(auditLog.action, 'indexer.event'))).length).toBe(0);
  });

  test('lock lost mid-run aborts cleanly with no partial writes', async () => {
    const m = mockClient({ head: 130, events: [deposit(110, 9n)] });
    const r = fakeRedis();
    const d = deps(m.client, r);
    d.lockTtlMs = 30;
    const origGetLogs = m.client.getLogs;
    m.client.getLogs = async (a) => {
      r.held.set('lock:indexer', 'someone-else'); // renewal now fails
      await new Promise((res) => setTimeout(res, 60));
      return origGetLogs(a);
    };
    expect((await runIndexOnce(d)).skipped).toBe('lock_lost');
    expect(await balance()).toBeNull();
    expect((await readCursor(t.db, 100)).lastSafeBlock).toBe(99);
  });

  test('shorter chain: heights above head are skipped when finding the ancestor', async () => {
    const m = mockClient({ head: 130, events: [deposit(110, 5n), deposit(115, 4n)] });
    await runIndexOnce(deps(m.client));
    expect(await balance()).toBe(9n);
    // head dropped below stored heights, hashes above 112 changed
    m.state.head = 125; // safe 113
    m.state.salt = 1;
    m.state.forkAt = 113;
    const real = m.client.getBlock;
    m.client.getBlock = async (a) => {
      if (a.blockNumber > 125n)
        throw Object.assign(new Error('Block not found'), { name: 'BlockNotFoundError' });
      return real(a);
    };
    m.state.events = [deposit(110, 5n)];
    const res = await runIndexOnce(deps(m.client));
    expect(res.rolledBackTo).toBe(112);
    expect(await balance()).toBe(5n);
  });

  test('no ancestor in window: CRITICAL, halt, no writes', async () => {
    const m = mockClient({ head: 130, events: [deposit(110, 5n)] });
    await runIndexOnce(deps(m.client));
    m.state.salt = 1;
    m.state.forkAt = 0;
    const errors: string[] = [];
    const d = deps(m.client);
    d.logger = {
      info: () => undefined,
      warn: () => undefined,
      error: (_o: object, msg: string) => void errors.push(msg),
    } as never;
    expect((await runIndexOnce(d)).skipped).toBe('no_ancestor');
    expect(errors.some((e) => e.includes('CRITICAL'))).toBe(true);
    expect(await balance()).toBe(5n);
  });

  test('unknown nodes are parked in kv and backfilled when the node row appears', async () => {
    const key = getAddress(`0x${'e2'.padStart(40, '0')}`);
    const owner = getAddress(`0x${'d2'.padStart(40, '0')}`);
    const m = mockClient({
      head: 140,
      events: [
        {
          block: 110,
          address: REG,
          name: 'NodeRegistered',
          args: { nodeId: 9n, owner, nodeKey: key, gpuClass: 1, ccCapable: false, attestationRef: hash(0) },
        },
        { block: 111, address: STK, name: 'Staked', args: { nodeId: 9n, owner, amount: 500n } },
      ],
    });
    m.state.stakeOf = async () => ({ active: 500n, pending: 0n });
    await runIndexOnce(deps(m.client));
    const parked = await t.sql`select key from kv where key like 'indexer:pending:%' order by key`;
    expect(parked.map((r) => r.key)).toEqual([`indexer:pending:${key.toLowerCase()}`, 'indexer:pending:9']);
    // B4 creates the node row later
    const [u] = await t.db
      .insert(users)
      .values({ address: owner.toLowerCase() } as never)
      .returning();
    const [n] = await t.db
      .insert(nodes)
      .values({
        owner: owner.toLowerCase(),
        userId: u?.id as string,
        nodeKey: key.toLowerCase(),
        nodePubkey: 'pk',
        name: 'n',
        engine: 'ollama',
        gpuClass: 1,
        lane: 'open',
        status: 'offline',
      })
      .returning();
    const r = fakeRedis();
    await runIndexOnce(deps(m.client, r));
    const [row] = await t.db
      .select()
      .from(nodes)
      .where(eq(nodes.id, n?.id as string));
    expect(row?.registered).toBe(true);
    expect(row?.onchainId).toBe(9n);
    expect(row?.stakeSpdl).toBe('500');
    expect((await t.sql`select key from kv where key like 'indexer:pending:%'`).length).toBe(0);
    expect(r.published.length).toBeGreaterThan(0);
  });

  test('range errors shrink; rate limits back off on the same range', async () => {
    const m = mockClient({ head: 200, events: [deposit(110, 5n)] });
    let n = 0;
    const real = m.client.getLogs;
    const seen: Array<[bigint, bigint]> = [];
    m.client.getLogs = async (a) => {
      seen.push([a.fromBlock, a.toBlock]);
      if (n++ < 2) throw new Error('HTTP 429 Too Many Requests: exceeded compute units');
      return real(a);
    };
    const waits: number[] = [];
    const d = deps(m.client);
    d.sleep = async (ms) => void waits.push(ms);
    await runIndexOnce(d);
    expect(waits).toEqual([1000, 2000]);
    expect(seen[0]).toEqual(seen[1]!);
    expect(seen[1]).toEqual(seen[2]!); // same range, not shrunk
    expect(await balance()).toBe(5n);
    // unrelated message mentioning 'limit' is not a range error
    const bad = mockClient({ head: 200, events: [] });
    let calls = 0;
    bad.client.getLogs = async () => {
      calls++;
      throw new Error('daily limit reached');
    };
    await t.reset();
    await expect(runIndexOnce(deps(bad.client))).rejects.toThrow('daily limit');
    expect(calls).toBe(1);
  });
});

describe('getLogs result cap', () => {
  test('the public RPC logs count limit reaches the indexer as a range error (through viem)', async () => {
    const pool = createRpcPool({
      publicUrl: 'https://public.test',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: {
              code: -32005,
              message: 'logs count limit exceeded (10000) consider refine/narrow down your query',
            },
          }),
        )) as unknown as typeof fetch,
    });
    const client = createPublicClient({
      transport: custom(
        { request: ({ method, params }) => pool.rpc(method, (params as unknown[] | undefined) ?? []) },
        { retryCount: 0 },
      ),
    });
    const err = await client.getLogs({ fromBlock: 1n, toBlock: 100_000n }).catch((e: unknown) => e);
    expect(isRateLimitError(err)).toBe(false);
    expect(isRangeError(err)).toBe(true);
  });
});
