import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  ARCHIVE_SCHEMA,
  apply,
  CLASSIFICATION,
  plan,
  rowCounts,
  schemaTables,
} from '../../scripts/chain-reset';
import { seedEveryTable } from '../../test/chain-reset-seed';
import { setupTestDb, type TestDb } from '../../test/db-setup';

describe('chain-reset classification', () => {
  test('every table of the schema is classified, and nothing else', () => {
    expect(Object.keys(CLASSIFICATION).sort()).toEqual(schemaTables());
  });
});

describe('chain-reset on a seeded database', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await setupTestDb();
  });
  afterAll(async () => {
    await t.sql.unsafe(`drop schema if exists ${ARCHIVE_SCHEMA} cascade`);
    await t.close();
  });
  beforeEach(async () => {
    await t.sql.unsafe(`drop schema if exists ${ARCHIVE_SCHEMA} cascade`);
    await t.reset();
    await seedEveryTable(t.sql);
  });

  const opts = { ignoreBlockers: false, acceptOwed: true };

  test('the dry run changes nothing', async () => {
    const before = await rowCounts(t.sql);
    const report = await plan(t.sql);
    expect(await rowCounts(t.sql)).toEqual(before);
    expect(report.owed.find((o) => o.name.startsWith('earnings not yet'))?.n).toBe(1000000n);
    const archive =
      await t.sql`select 1 from information_schema.schemata where schema_name = ${ARCHIVE_SCHEMA}`;
    expect(archive).toHaveLength(0);
  });

  test('refuses while old-chain amounts are open unless accepted', async () => {
    await expect(apply(t.sql, { ignoreBlockers: false, acceptOwed: false })).rejects.toThrow('--accept-owed');
    expect((await rowCounts(t.sql)).epochs).toBe(1n);
  });

  test('resets chain state, keeps users and cards, archives what it removes, and is idempotent', async () => {
    await apply(t.sql, opts);
    const after = await rowCounts(t.sql);
    for (const table of [
      'earning_events',
      'epochs',
      'epoch_balances',
      'claims',
      'floor_payments',
      'x402_payments',
    ])
      expect(after[table]).toBe(0n);
    expect(after.users).toBe(2n);
    expect(after.cards).toBe(1n);
    expect(after.card_operations).toBe(2n);
    expect(after.jobs).toBe(2n);
    expect(after.stock_tokens).toBe(1n);

    const [bal] =
      await t.sql`select sum(balance_usdc_micros)::text as b, sum(reserved_usdc_micros)::text as r from buyer_balances`;
    expect(bal).toEqual({ b: '0', r: '0' });
    const [ledger] =
      await t.sql`select sum(usdc_micros)::text as s from buyer_ledger where buyer_id = ${'00000000-0000-4000-8000-0000000000b1'}`;
    expect(ledger?.s).toBe('0'); // 12.5 - 0.5 - 12 adjust
    expect(await t.sql`select 1 from jobs where x402_payment_id is not null`).toHaveLength(0);

    const nodes =
      await t.sql`select registered, onchain_id, binding_sig, stake_spdl::text as stake, status, benchmark, is_house from nodes order by name`;
    expect(nodes.map((n) => [n.registered, n.onchain_id, n.binding_sig, n.stake, n.status])).toEqual([
      [false, null, null, '0', 'offline'], // gpu was deactivated
      [false, null, null, '0', 'online'], // house
    ]);
    expect(nodes[1]?.benchmark).toEqual({ tps: 40 });
    expect(nodes[1]?.is_house).toBe(true);

    expect((await t.sql`select status from relay_orders order by request_id`).map((r) => r.status)).toEqual([
      'expired',
      'expired',
      'success',
    ]);
    expect((await t.sql`select status from slash_cases order by reason`).map((r) => r.status)).toEqual([
      'dismissed',
      'executed',
    ]);
    expect((await t.sql`select key from kv order by key`).map((r) => r.key)).toEqual([
      'canary:embvec:m:abc',
      expect.stringContaining('node:unsuspended:'),
    ]);
    expect((await t.sql`select action from audit_log order by action`).map((r) => r.action)).toEqual([
      'chain.reset',
      'node.house',
    ]);

    const archived =
      await t.sql`select table_name from information_schema.tables where table_schema = ${ARCHIVE_SCHEMA} order by 1`;
    expect(archived.map((r) => r.table_name)).toContain('earning_events');
    const [a] = await t.sql.unsafe(`select count(*)::int as n from ${ARCHIVE_SCHEMA}.earning_events`);
    expect(a?.n).toBe(2);

    // a second apply is refused: it would wipe the new chain's state after go-live
    await expect(apply(t.sql, opts)).rejects.toThrow('already reset');
    expect(await rowCounts(t.sql)).toEqual(after);
    // with --force-rerun nothing is left to do and nothing is duplicated
    const again = await apply(t.sql, { ...opts, forceRerun: true });
    expect(again.every((d) => d.touched === 0)).toBe(true);
    // only the forced run's own audit row is new
    expect(await rowCounts(t.sql)).toEqual({ ...after, audit_log: (after.audit_log ?? 0n) + 1n });
    const [a2] = await t.sql.unsafe(`select count(*)::int as n from ${ARCHIVE_SCHEMA}.earning_events`);
    expect(a2?.n).toBe(2);
  });

  test('an apply that touches nothing still writes the re-run guard', async () => {
    await t.reset();
    const done = await apply(t.sql, opts);
    expect(done.every((d) => d.touched === 0)).toBe(true);
    const rows = await t.sql`select 1 from audit_log where action = 'chain.reset'`;
    expect(rows).toHaveLength(1);
    await expect(apply(t.sql, opts)).rejects.toThrow('already reset');
  });

  test('blockers stop the reset', async () => {
    await t.sql`update relay_orders set status = 'pending' where request_id = '0xr1'`;
    await expect(apply(t.sql, opts)).rejects.toThrow('blocked');
    await expect(apply(t.sql, { ...opts, ignoreBlockers: true })).resolves.toBeDefined();
  });
});
