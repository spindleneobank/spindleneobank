/**
 * Chain-state reset for a database that served another chain.
 *
 * Keeps users, cards and everything that does not depend on a chain; clears or resets what was derived from the old
 * chain's contracts (indexer cursor, epochs and proofs, claims, vault balances, x402 payments, node registrations).
 * Every row it removes or changes is first copied into the `chain_reset_archive` schema (one table per source
 * table, created once and never overwritten), so nothing is lost and the owner can settle old-chain balances.
 *
 *   bun run scripts/chain-reset.ts                                  dry run: counts and what would happen
 *   bun run scripts/chain-reset.ts --apply --i-have-a-backup        one transaction; runs once
 *   flags: --accept-owed (needed when earnings, claimable amounts or buyer balances are still open on the old
 *          chain), --ignore-blockers (in-flight claims, root posts, Relay deposits or x402 settlements),
 *          --force-rerun (apply again after a completed reset: refused by default, see below)
 *   Once applied it leaves a `chain.reset` row in audit_log and refuses to apply again: after go-live the new
 *   chain's earnings, epochs, claims, balances and registrations would be wiped.
 *   env: DATABASE_URL (required; never printed). Run it with the api and worker stopped, after the new release's
 *   migrations have run (the USDC column rename must be applied).
 *
 * Table classification (every table in src/db/schema.ts must appear here; chain-reset.test.ts enforces it):
 *
 *   keep    users            identity; the address is chain independent
 *   keep    sessions         SIWE sessions carry no chain state
 *   keep    enrollments      node pairing/enrollment tokens; no chain state
 *   keep    buyers           one row per payer address; api_keys and jobs reference it
 *   keep    api_keys         keys, caps and revocations are account settings
 *   keep    jobs             usage history; only the link to its x402 payment is cleared (payments are reset)
 *   keep    receipts         signed usage receipts of past jobs
 *   keep    rate_card        pricing, not chain state
 *   keep    models           catalogue
 *   keep    card_profiles    cardholder data (encrypted); cards must survive
 *   keep    cards            issued cards at the card provider
 *   keep    card_operations  card issue/top-up history and open invoices (payable through a fresh quote)
 *   keep    card_transactions  provider transactions
 *   keep    card_webhook_events  provider event log (replay protection)
 *   keep    stock_tokens     the stock pools live on the stocks chain, which does not change
 *   keep    node_attestations  hardware attestation evidence of a node
 *   keep    canary_results   quality history of a node
 *   keep    probe_results    benchmark history of a node
 *   keep    job_reports      buyer reports of a job
 *   keep    buyer_ledger     history; a negative `adjust` row per non-zero balance keeps the sum equal to the balance
 *   keep    audit_log        history; only the indexer's reorg journal (`indexer.event`) is cleared
 *   keep    kv               canary vectors, node unsuspend marks; only chain-derived keys are cleared (below)
 *   partial nodes            identity (key, owner, name, hardware, reputation, house flag) is kept; the on-chain
 *                            registration is cleared: onchain_id, registered, binding_sig, binding_deadline, stakes,
 *                            the `deactivated` status (set by the old chain's NodeDeactivated) and benchmark.identity.
 *                            Operators must re-register on the new chain.
 *   partial buyer_balances   balance and reserved go to zero (they mirror old-chain vault deposits; the owner settles
 *                            them there)
 *   partial relay_orders     unsent quotes (quoted, signing) become expired; finished orders stay as history
 *   partial slash_cases      open/submitted cases become dismissed (they name old-chain node ids); executed stay
 *   reset   earning_events   earnings were assigned to old-chain epochs/roots; kept rows would be paid again on the
 *                            new chain and the claimed-so-far arithmetic would no longer match
 *   reset   epochs, epoch_balances   Merkle roots and cumulative balances of the old chain's SpindleClaims
 *   reset   claims           claims paid by the old SpindleClaims (also the "already claimed" side of the arithmetic)
 *   reset   floor_payments   per-epoch floor payouts, derived from the epochs above
 *   reset   x402_payments    permit/session payments signed for the old chain and its settlement transactions
 *   kv keys cleared: indexer:* (cursor, pending, stake resync), epoch:* (posting attempts, alerts), floor:alert,
 *           keeper and keeper:* (balance state in the old gas token), x402:surcharge (priced in the old gas token)
 *   ask     none. Decisions the owner should know about are in the dry-run summary and the runbook: the earnings
 *           and claims history on the provider dashboard starts at zero (it is archived, not shown), and suspended
 *           nodes stay suspended.
 *
 * Redis (x402 sessions and challenges) is not touched here; the runbook clears `x402:*`.
 */
import { getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import * as schema from '../src/db/schema';

export type Action = 'keep' | 'partial' | 'reset';
export const ARCHIVE_SCHEMA = 'chain_reset_archive';

/** Every table of the schema and what happens to it. */
export const CLASSIFICATION: Record<string, Action> = {
  users: 'keep',
  sessions: 'keep',
  enrollments: 'keep',
  buyers: 'keep',
  api_keys: 'keep',
  jobs: 'keep',
  receipts: 'keep',
  rate_card: 'keep',
  models: 'keep',
  card_profiles: 'keep',
  cards: 'keep',
  card_operations: 'keep',
  card_transactions: 'keep',
  card_webhook_events: 'keep',
  stock_tokens: 'keep',
  node_attestations: 'keep',
  canary_results: 'keep',
  probe_results: 'keep',
  job_reports: 'keep',
  buyer_ledger: 'keep',
  audit_log: 'keep',
  kv: 'keep',
  nodes: 'partial',
  buyer_balances: 'partial',
  relay_orders: 'partial',
  slash_cases: 'partial',
  earning_events: 'reset',
  epochs: 'reset',
  epoch_balances: 'reset',
  claims: 'reset',
  floor_payments: 'reset',
  x402_payments: 'reset',
};

/** Tables in the Drizzle schema. */
export function schemaTables(): string[] {
  return (Object.values(schema) as unknown[])
    .filter((t): t is PgTable => is(t, PgTable))
    .map((t) => getTableName(t))
    .sort();
}

const CHAIN_KV = `(key like 'indexer:%' or key like 'epoch:%' or key in ('floor:alert', 'keeper', 'x402:surcharge') or key like 'keeper:%')`;

type Step = {
  table: string;
  what: string;
  /** Rows the step touches, and the SQL that does it. `archive` copies those rows before it runs. */
  count: string;
  run: string;
  archive?: string;
};

const STEPS: Step[] = [
  {
    table: 'jobs',
    what: 'clear the link to x402 payments',
    count: 'select count(*) from jobs where x402_payment_id is not null',
    run: 'update jobs set x402_payment_id = null where x402_payment_id is not null',
    archive: 'select id, x402_payment_id from jobs where x402_payment_id is not null',
  },
  ...(
    ['earning_events', 'epoch_balances', 'epochs', 'claims', 'floor_payments', 'x402_payments'] as const
  ).map(
    (t): Step => ({
      table: t,
      what: 'archive and delete all rows',
      count: `select count(*) from ${t}`,
      run: `delete from ${t}`,
      archive: `select * from ${t}`,
    }),
  ),
  {
    table: 'buyer_ledger',
    what: 'write an `adjust` row that zeroes each non-zero balance',
    count: 'select count(*) from buyer_balances where balance_usdc_micros <> 0',
    run: `insert into buyer_ledger (buyer_id, kind, usdc_micros)
          select buyer_id, 'adjust', -balance_usdc_micros from buyer_balances where balance_usdc_micros <> 0`,
  },
  {
    table: 'buyer_balances',
    what: 'balance and reserved to zero',
    count: 'select count(*) from buyer_balances where balance_usdc_micros <> 0 or reserved_usdc_micros <> 0',
    run: `update buyer_balances set balance_usdc_micros = 0, reserved_usdc_micros = 0, updated_at = now()
          where balance_usdc_micros <> 0 or reserved_usdc_micros <> 0`,
    archive: 'select * from buyer_balances where balance_usdc_micros <> 0 or reserved_usdc_micros <> 0',
  },
  {
    table: 'nodes',
    what: 'clear the on-chain registration (operators re-register)',
    count: `select count(*) from nodes where onchain_id is not null or registered or binding_sig is not null
            or binding_deadline is not null or stake_spdl <> 0 or stake_pending <> 0 or status = 'deactivated'
            or benchmark ? 'identity'`,
    run: `update nodes set onchain_id = null, registered = false, binding_sig = null, binding_deadline = null,
            stake_spdl = 0, stake_pending = 0,
            status = case when status = 'deactivated' then 'offline' else status end,
            benchmark = case when benchmark ? 'identity' then benchmark - 'identity' else benchmark end
          where onchain_id is not null or registered or binding_sig is not null or binding_deadline is not null
            or stake_spdl <> 0 or stake_pending <> 0 or status = 'deactivated' or benchmark ? 'identity'`,
    archive: `select * from nodes where onchain_id is not null or registered or binding_sig is not null
              or binding_deadline is not null or stake_spdl <> 0 or stake_pending <> 0 or status = 'deactivated'
              or benchmark ? 'identity'`,
  },
  {
    table: 'relay_orders',
    what: 'unsent quotes become expired',
    count: `select count(*) from relay_orders where status in ('quoted', 'signing')`,
    run: `update relay_orders set status = 'expired', updated_at = now() where status in ('quoted', 'signing')`,
    archive: `select * from relay_orders where status in ('quoted', 'signing')`,
  },
  {
    table: 'slash_cases',
    what: 'open and submitted cases become dismissed',
    count: `select count(*) from slash_cases where status in ('open', 'submitted')`,
    run: `update slash_cases set status = 'dismissed' where status in ('open', 'submitted')`,
    archive: `select * from slash_cases where status in ('open', 'submitted')`,
  },
  {
    table: 'kv',
    what: 'delete chain-derived keys (indexer cursor and pending, epoch state, keeper, surcharge)',
    count: `select count(*) from kv where ${CHAIN_KV}`,
    run: `delete from kv where ${CHAIN_KV}`,
    archive: `select * from kv where ${CHAIN_KV}`,
  },
  {
    table: 'audit_log',
    what: "delete the indexer's reorg journal",
    count: `select count(*) from audit_log where action = 'indexer.event'`,
    run: `delete from audit_log where action = 'indexer.event'`,
    archive: `select * from audit_log where action = 'indexer.event'`,
  },
];

/** In-flight work that must finish (or be given up on) before the reset. */
const BLOCKERS: { name: string; sql: string }[] = [
  {
    name: 'Relay deposits in flight (relay_orders submitted/pending)',
    sql: `select count(*) from relay_orders where status in ('submitted', 'pending')`,
  },
  {
    name: 'claims in flight (claims submitted)',
    sql: `select count(*) from claims where status = 'submitted'`,
  },
  {
    name: 'root posts in flight (epochs posting)',
    sql: `select count(*) from epochs where status = 'posting'`,
  },
  {
    name: 'x402 payments being settled (closing/settling)',
    sql: `select count(*) from x402_payments where status in ('closing', 'settling')`,
  },
];

/** Money that is still open on the old chain: the owner settles it there; the reset forgets it. */
const OWED: { name: string; sql: string }[] = [
  {
    name: 'earnings not yet in a posted root (micros)',
    sql: `select coalesce(sum(usdc_micros), 0) from earning_events where epoch is null`,
  },
  {
    name: 'posted but unclaimed earnings (micros)',
    sql: `select greatest(coalesce((select sum(b.cumulative_usdc_micros) from epoch_balances b
            where b.epoch = (select max(epoch) from epochs where status = 'posted')), 0)
          - coalesce((select sum(amount_usdc_micros) from claims where status = 'confirmed'), 0), 0)`,
  },
  {
    name: 'buyer vault balances (micros)',
    sql: 'select coalesce(sum(balance_usdc_micros), 0) from buyer_balances',
  },
];

type Sql = postgres.Sql;

async function one(sql: Sql | postgres.TransactionSql, query: string): Promise<bigint> {
  const rows = await sql.unsafe(query);
  return BigInt(String(Object.values(rows[0] ?? { v: 0 })[0] ?? 0));
}

export async function rowCounts(sql: Sql | postgres.TransactionSql): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  for (const t of Object.keys(CLASSIFICATION)) out[t] = await one(sql, `select count(*) from ${t}`);
  return out;
}

async function preflight(sql: Sql | postgres.TransactionSql): Promise<void> {
  const tables = new Set(schemaTables());
  const known = new Set(Object.keys(CLASSIFICATION));
  const unclassified = [...tables].filter((t) => !known.has(t));
  if (unclassified.length > 0) throw new Error(`tables without a classification: ${unclassified.join(', ')}`);
  const live = await sql`select table_name from information_schema.tables where table_schema = 'public'`;
  const missing = Object.keys(CLASSIFICATION).filter((t) => !live.some((r) => r.table_name === t));
  if (missing.length > 0)
    throw new Error(`database lacks tables: ${missing.join(', ')}. Run the migrations first.`);
  const renamed = await sql`select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'buyer_ledger' and column_name = 'usdc_micros'`;
  if (renamed.length === 0) throw new Error('buyer_ledger.usdc_micros is missing: run the migrations first');
}

export type Report = {
  rows: { table: string; action: Action; before: bigint; touched: bigint; what: string }[];
  blockers: { name: string; n: bigint }[];
  owed: { name: string; n: bigint }[];
};

/** Counts only; changes nothing. */
export async function plan(sql: Sql): Promise<Report> {
  await preflight(sql);
  const before = await rowCounts(sql);
  const rows: Report['rows'] = [];
  for (const t of Object.keys(CLASSIFICATION)) {
    const steps = STEPS.filter((s) => s.table === t);
    if (steps.length === 0) {
      rows.push({
        table: t,
        action: CLASSIFICATION[t] as Action,
        before: before[t] ?? 0n,
        touched: 0n,
        what: 'kept as is',
      });
      continue;
    }
    for (const s of steps) {
      rows.push({
        table: t,
        action: CLASSIFICATION[t] as Action,
        before: before[t] ?? 0n,
        touched: await one(sql, s.count),
        what: s.what,
      });
    }
  }
  const blockers = [];
  for (const b of BLOCKERS) blockers.push({ name: b.name, n: await one(sql, b.sql) });
  const owed = [];
  for (const o of OWED) owed.push({ name: o.name, n: await one(sql, o.sql) });
  return { rows, blockers, owed };
}

export type Opts = { ignoreBlockers: boolean; acceptOwed: boolean; forceRerun?: boolean };

/** Applies every step in one transaction. Returns the rows each step touched. Idempotent. */
export async function apply(
  sql: Sql,
  opts: Opts,
): Promise<{ table: string; what: string; touched: number }[]> {
  const report = await plan(sql);
  const earlier =
    await sql`select created_at from audit_log where action = 'chain.reset' order by created_at limit 1`;
  if (earlier.length > 0 && !opts.forceRerun)
    throw new Error(
      `refusing to apply: this database was already reset on ${new Date(earlier[0]?.created_at).toISOString()} (audit_log chain.reset). Running it again after go-live would delete the new chain's earnings, epochs, claims, balances and node registrations. Pass --force-rerun only if you mean that.`,
    );
  const blocked = report.blockers.filter((b) => b.n > 0n);
  if (blocked.length > 0 && !opts.ignoreBlockers)
    throw new Error(
      `blocked by in-flight work (let it finish or pass --ignore-blockers): ${blocked.map((b) => `${b.name}: ${b.n}`).join('; ')}`,
    );
  const owed = report.owed.filter((o) => o.n > 0n);
  if (owed.length > 0 && !opts.acceptOwed)
    throw new Error(
      `old-chain amounts are still open (settle them there, or pass --accept-owed): ${owed.map((o) => `${o.name}: ${o.n}`).join('; ')}`,
    );

  const done: { table: string; what: string; touched: number }[] = [];
  await sql.begin(async (tx) => {
    await tx.unsafe(`create schema if not exists ${ARCHIVE_SCHEMA}`);
    for (const s of STEPS) {
      const touched = await one(tx, s.count);
      if (touched > 0n && s.archive) {
        // Archive tables are created once; a rerun never overwrites them. A step that touches the same table
        // twice (none today) would need distinct names.
        const exists = await tx`select 1 from information_schema.tables
          where table_schema = ${ARCHIVE_SCHEMA} and table_name = ${s.table}`;
        if (exists.length === 0) await tx.unsafe(`create table ${ARCHIVE_SCHEMA}.${s.table} as ${s.archive}`);
        else await tx.unsafe(`insert into ${ARCHIVE_SCHEMA}.${s.table} ${s.archive}`);
      }
      if (touched > 0n) await tx.unsafe(s.run);
      done.push({ table: s.table, what: s.what, touched: Number(touched) });
    }
    // Always written, even when no step touched a row, so a later apply is refused either way.
    await tx`insert into audit_log (actor, action, subject, details)
      values ('chain-reset', 'chain.reset', ${ARCHIVE_SCHEMA}, ${JSON.stringify(done)}::text::jsonb)`;
  });
  return done;
}

function describeDb(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

function printTable(rows: string[][]): void {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? [];
  for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  '));
}

function usage(): void {
  console.log(`Chain-state reset (see the header of scripts/chain-reset.ts for the table classification).

  bun run scripts/chain-reset.ts                              dry run (default): counts and actions, changes nothing
  bun run scripts/chain-reset.ts --apply --i-have-a-backup    do it, in one transaction (idempotent)

  --accept-owed       proceed although earnings, claimable amounts or buyer balances are still open on the old chain
  --force-rerun       apply again although a reset was already recorded (destroys the new chain's state)
  --ignore-blockers   proceed although claims, root posts, Relay deposits or x402 settlements are in flight
  DATABASE_URL        required. Stop the api and worker first and run the new release's migrations before this.`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) return usage();
  const unknown = argv.filter(
    (a) =>
      !['--apply', '--i-have-a-backup', '--accept-owed', '--ignore-blockers', '--force-rerun'].includes(a),
  );
  if (unknown.length > 0) {
    usage();
    throw new Error(`unknown argument: ${unknown.join(' ')}`);
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const doApply = argv.includes('--apply');
  if (doApply && !argv.includes('--i-have-a-backup'))
    throw new Error('refusing to apply without --i-have-a-backup (take a pg_dump first)');

  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    console.log(
      `database: ${describeDb(url)}\nmode: ${doApply ? 'APPLY' : 'dry run (nothing is changed)'}\n`,
    );
    const report = await plan(sql);
    printTable([
      ['table', 'class', 'rows', 'affected', 'action'],
      ...report.rows.map((r) => [r.table, r.action, String(r.before), String(r.touched), r.what]),
    ]);
    console.log('\nin flight (blockers):');
    for (const b of report.blockers) console.log(`  ${b.n > 0n ? 'BLOCKS' : 'ok    '} ${b.name}: ${b.n}`);
    console.log('open on the old chain (needs --accept-owed when non-zero):');
    for (const o of report.owed) console.log(`  ${o.n > 0n ? 'OPEN  ' : 'ok    '} ${o.name}: ${o.n}`);
    if (!doApply) {
      console.log(
        '\ndry run only. Back up, stop api and worker, then re-run with --apply --i-have-a-backup.',
      );
      return;
    }
    const done = await apply(sql, {
      ignoreBlockers: argv.includes('--ignore-blockers'),
      acceptOwed: argv.includes('--accept-owed'),
      forceRerun: argv.includes('--force-rerun'),
    });
    console.log('\napplied:');
    for (const d of done) console.log(`  ${d.table}: ${d.touched} (${d.what})`);
    const after = await rowCounts(sql);
    console.log('\nrow counts after:');
    printTable([['table', 'rows'], ...Object.entries(after).map(([t, n]) => [t, String(n)])]);
    console.log(`\narchive: schema ${ARCHIVE_SCHEMA} (keep it until the old chain is settled)`);
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
