/**
 * Fills every table with rows that exercise scripts/chain-reset.ts: old-chain state next to state that must
 * survive. Used by chain-reset.test.ts, and for rehearsals on a scratch database:
 *   DATABASE_URL=postgres://…/scratch bun run test/chain-reset-seed.ts
 */
import postgres from 'postgres';

const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const N1 = '00000000-0000-4000-8000-0000000000a1';
const N2 = '00000000-0000-4000-8000-0000000000a2';
const B1 = '00000000-0000-4000-8000-0000000000b1';
const B2 = '00000000-0000-4000-8000-0000000000b2';
const P1 = '00000000-0000-4000-8000-0000000000c1';
const J1 = '00000000-0000-4000-8000-0000000000d1';
const J2 = '00000000-0000-4000-8000-0000000000d2';
const C1 = '00000000-0000-4000-8000-0000000000e1';
const O1 = '00000000-0000-4000-8000-0000000000f1';
const O2 = '00000000-0000-4000-8000-0000000000f2';
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;

export async function seedEveryTable(sql: postgres.Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe(`
      insert into users (id, address) values ('${U1}', '${A(1)}'), ('${U2}', '${A(2)}');
      insert into sessions (user_id, token_hash, expires_at) values ('${U1}', 'tok1', now() + interval '1 day');
      insert into enrollments (user_id, kind, token_hash, status, expires_at) values ('${U1}', 'token', 'enr1', 'approved', now() + interval '1 day');
      insert into nodes (id, onchain_id, owner, user_id, node_key, node_pubkey, name, engine, gpu_class, lane, binding_sig, binding_deadline, registered, stake_spdl, stake_pending, status, benchmark, is_house)
        values ('${N1}', 7, '${A(1)}', '${U1}', '${A(11)}', '04aa', 'house', 'ollama', 0, 'open', '0xsig', 1790000000, true, 5000, 100, 'online', '{"identity": {"agentId": "1"}, "tps": 40}', true),
               ('${N2}', 8, '${A(2)}', '${U2}', '${A(12)}', '04bb', 'gpu', 'vllm', 2, 'open', null, null, true, 0, 0, 'deactivated', null, false);
      insert into node_attestations (node_id, quote_hash, verified) values ('${N1}', 'q1', true);
      insert into buyers (id, user_id, address) values ('${B1}', '${U1}', '${A(1)}'), ('${B2}', null, '${A(3)}');
      insert into api_keys (buyer_id, key_prefix, key_hash) values ('${B1}', 'sk_', 'h1');
      insert into buyer_balances (buyer_id, balance_usdc_micros, reserved_usdc_micros) values ('${B1}', 12000000, 500000), ('${B2}', 0, 0);
      insert into buyer_ledger (buyer_id, kind, usdc_micros, tx_hash, log_index) values ('${B1}', 'deposit', 12500000, '0xdep', 0), ('${B1}', 'charge', -500000, null, null);
      insert into x402_payments (id, payment_id, payer, scheme, status, settle_tx) values ('${P1}', 'pay1', '${A(3)}', 'exact', 'settled', '0xsettle');
      insert into jobs (id, buyer_id, node_id, lane, model, kind, unit_kind, pay_mode, x402_payment_id, status)
        values ('${J1}', '${B1}', '${N1}', 'open', 'm', 'chat', 'tokens_1m', 'balance', null, 'completed'),
               ('${J2}', '${B2}', '${N2}', 'open', 'm', 'chat', 'tokens_1m', 'x402', '${P1}', 'completed');
      insert into receipts (job_id, node_id, cose, payload, verified) values ('${J1}', '${N1}', '\\x00', '{}', true);
      insert into earning_events (ts, node_id, owner, job_id, kind, usdc_micros, epoch)
        values (now() - interval '2 hours', '${N1}', '${A(1)}', '${J1}', 'job', 4000000, 10),
               (now() - interval '1 hour', '${N2}', '${A(2)}', '${J2}', 'job', 1000000, null);
      insert into rate_card (day, gpu_class, lane, unit_kind, provider_usdc_micros_per_unit, buyer_usdc_micros_per_unit) values (current_date, 0, 'open', 'job', 1, 2);
      insert into models (id) values ('m');
      insert into epochs (epoch, root, total_earned_usdc_micros, owners, tree_path, status, posted_at) values (10, '0xroot', 4000000, 1, 'epoch-10.json', 'posted', now());
      insert into epoch_balances (epoch, owner, cumulative_usdc_micros) values (10, '${A(1)}', 4000000);
      insert into claims (owner, epoch, amount_usdc_micros, tx_hash, status) values ('${A(1)}', 10, 1000000, '0xclaim', 'confirmed');
      insert into floor_payments (epoch, node_id, usdc_micros) values (10, '${N1}', 100);
      insert into card_profiles (user_id, email_enc) values ('${U1}', 'enc');
      insert into cards (id, user_id, product, status, provider_card_id) values ('${C1}', '${U1}', 'virtual', 'issued', 'pc1');
      insert into card_operations (id, card_id, user_id, kind, amount_usd_cents, network, status)
        values ('${O1}', '${C1}', '${U1}', 'topup', 1000, 'bsc', 'awaiting_payment'),
               ('${O2}', '${C1}', '${U1}', 'topup', 2000, 'bsc', 'completed');
      insert into card_transactions (card_id, provider_txn_id, amount_cents) values ('${C1}', 'tx1', 100);
      insert into card_webhook_events (provider_event_id, payload_hash) values ('ev1', 'ph1');
      insert into relay_orders (card_operation_id, user_id, request_id, status) values
        ('${O1}', '${U1}', '0xr1', 'quoted'), ('${O1}', '${U1}', '0xr2', 'signing'), ('${O2}', '${U1}', '0xr3', 'success');
      insert into stock_tokens (address, symbol, decimals, enabled) values ('${A(99)}', 'NVDA', 18, true);
      insert into kv (key, value) values ('indexer:cursor', '{"lastSafeBlock": 5000000, "recent": []}'), ('indexer:pending:x', '{}'),
        ('epoch:alert', '{}'), ('keeper', '{}'), ('keeper:status', '{}'), ('x402:surcharge', '{}'), ('canary:embvec:m:abc', '[1]'), ('node:unsuspended:${N1}', '1');
      insert into canary_results (node_id, pass) values ('${N1}', true);
      insert into probe_results (node_id, class_ok) values ('${N1}', true);
      insert into slash_cases (node_id, reason, status) values ('${N1}', 'bad', 'open'), ('${N2}', 'old', 'executed');
      insert into job_reports (job_id, node_id, reporter, reason) values ('${J1}', '${N1}', '${A(3)}', 'other');
      insert into audit_log (actor, action, subject) values ('indexer', 'indexer.event', '0xl:0'), ('admin', 'node.house', 'n1');
    `);
  });
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await seedEveryTable(sql);
    console.log('seeded');
  } finally {
    await sql.end();
  }
}
