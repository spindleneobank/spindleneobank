/**
 * `bun run dev:bootstrap`: turns a fresh dev stack (anvil fork of the app chain + postgres) into a complete local world.
 * Idempotent: every step checks before acting; a second run changes nothing.
 * Flags: --reset-fork  re-fork anvil at a recent upstream block (wipes local chain state) even if deployed.
 */

import { randomBytes } from 'node:crypto';
import { type Address, getAddress } from 'viem';
import { ALL_ACCOUNTS, account, privateKey } from './lib/accounts';
import {
  ANVIL_URL,
  DEV_CHAIN_ID,
  deployContracts,
  forkStateAvailable,
  hasCode,
  publicClient,
  readDeployment,
  refork,
  registerHouseNode,
  seedEth,
  seedSpdl,
  seedUsdc,
  waitForAnvil,
  warmFork,
} from './lib/chain';
import { readEnvFile, updateEnvFile } from './lib/env';
import { BACKEND_ENV_DEV, DEPLOYMENT_FILE, WEB_ENV_DEV } from './lib/paths';
import { seed } from './seed';

const log = (msg: string) => console.log(`[bootstrap] ${msg}`);
const lc = (a: string) => a.toLowerCase();

/**
 * Elysium's public RPC is an archive node, so a pinned fork stays readable and nothing re-forks by itself.
 * `--reset-fork` is the explicit tool (wipes local chain state).
 */
async function ensureFork(): Promise<void> {
  if (process.argv.includes('--reset-fork')) {
    const block = await refork();
    log(`re-forked anvil at upstream block ${block} (local chain state reset)`);
    return;
  }
  if (!(await forkStateAvailable())) {
    throw new Error(
      'the fork cannot read upstream state (USDC not readable). Check FORK_URL / the upstream RPC; ' +
        '--reset-fork re-forks anvil (wipes local chain state).',
    );
  }
}

async function main() {
  log(`waiting for anvil at ${ANVIL_URL}`);
  await waitForAnvil();
  log(`anvil ok (chain ${DEV_CHAIN_ID})`);

  let dep = readDeployment();
  const deployed = !!dep && (await hasCode(dep.addresses.registry));
  await ensureFork();
  const needsDeploy = process.argv.includes('--reset-fork') || !deployed;
  await warmFork();

  if (needsDeploy) {
    log('deploying contracts (forge script, FORK=1 DEPLOY_DEV_STUBS=true)');
    deployContracts();
    dep = readDeployment();
  } else {
    log('contracts already deployed: skipping deploy');
  }
  if (!dep) throw new Error(`deployment file missing after deploy: ${DEPLOYMENT_FILE}`);
  const a = dep.addresses;

  const usdc = await seedUsdc();
  log(
    usdc.method === 'none'
      ? 'USDC: accounts 0-9 already hold 10,000'
      : `USDC: topped up ${usdc.accounts} accounts via ${usdc.method}`,
  );
  log(`HYPE: topped up ${await seedEth()} accounts to 10 HYPE`);
  log(`MockSPDL: minted for ${await seedSpdl(a.spdl)} accounts`);

  const house = await registerHouseNode(a.registry);
  log(`house node: ${house}`);

  // env files
  const backendChanged = updateEnvFile(BACKEND_ENV_DEV, {
    USDC_ADDRESS: lc(a.usdc),
    PERMIT2_ADDRESS: lc(a.permit2),
    ERC8004_IDENTITY_ADDRESS: lc(a.erc8004Identity),
    SPDL_ADDRESS: lc(a.spdl),
    REGISTRY_ADDRESS: lc(a.registry),
    STAKING_ADDRESS: lc(a.staking),
    CLAIMS_ADDRESS: lc(a.claims),
    VAULT_ADDRESS: lc(a.vault),
    RELAY_STUB_ADDRESS: lc(a.relayStub),
    CHAIN_ID: String(DEV_CHAIN_ID),
    TREASURY_ADDRESS: lc(account(2).address),
    HOUSE_OWNER_ADDRESS: lc(account(0).address),
    ADMIN_ADDRESSES: lc(account(0).address),
    DEPLOY_BLOCK: String(dep.deployBlock),
    KEEPER_PRIVATE_KEY: privateKey(1), // anvil account 1: public dev key
  });
  // Mock-only secrets: generated once when empty and IZIPAY_MODE is not live (never overwrite real keys).
  const current = readEnvFile(BACKEND_ENV_DEV);
  const mockSecrets: Record<string, string> = {};
  if ((current.IZIPAY_MODE ?? 'mock') !== 'live') {
    for (const k of ['IZIPAY_API_KEY', 'IZIPAY_API_SECRET', 'IZIPAY_WEBHOOK_SECRET']) {
      if (!current[k]) mockSecrets[k] = randomBytes(24).toString('hex');
    }
  }
  if (!current.CARD_DATA_ENC_KEY) mockSecrets.CARD_DATA_ENC_KEY = randomBytes(32).toString('hex');
  backendChanged.push(...updateEnvFile(BACKEND_ENV_DEV, mockSecrets));
  const webChanged = updateEnvFile(WEB_ENV_DEV, {
    VITE_CHAIN_ID: String(DEV_CHAIN_ID),
    VITE_RPC_URL: process.env.DEV_PUBLIC_RPC_URL ?? ANVIL_URL,
    VITE_USDC_ADDRESS: getAddress(a.usdc),
    VITE_PERMIT2_ADDRESS: getAddress(a.permit2),
    VITE_SPDL_ADDRESS: getAddress(a.spdl),
    VITE_REGISTRY_ADDRESS: getAddress(a.registry),
    VITE_STAKING_ADDRESS: getAddress(a.staking),
    VITE_CLAIMS_ADDRESS: getAddress(a.claims),
    VITE_VAULT_ADDRESS: getAddress(a.vault),
  });
  log(`backend.env.dev: ${backendChanged.length ? `updated ${backendChanged.join(', ')}` : 'unchanged'}`);
  log(`web/.env.development.local: ${webChanged.length ? `updated ${webChanged.join(', ')}` : 'unchanged'}`);

  // DB seed. Stock pools live on the stocks chain, not on the fork, so the curated token rows are verified
  // against their live pools (read-only) and upserted; a failed lookup only skips that row.
  const s = await seed({});
  process.env.DATABASE_URL ??=
    process.env.BOOTSTRAP_DATABASE_URL ?? 'postgres://spindle:spindle@127.0.0.1:7232/spindle';
  const { DEFAULT_STOCKS, upsertVerified } = await import('../src/modules/stocks/service');
  let stocksOk = 0;
  for (const st of DEFAULT_STOCKS) {
    const v = await upsertVerified(st.address, true).catch(() => undefined);
    if (v?.ok) stocksOk++;
    else log(`stock ${st.symbol} not seeded: ${v && !v.ok ? v.reason : 'error'}`);
  }
  log(`stock_tokens: ${stocksOk}/${DEFAULT_STOCKS.length} verified and enabled`);
  log(`db seed: +${s.rateCard} rate_card, +${s.models} models, +${s.admin} admin users`);

  summary(a, dep.deployBlock);
}

function summary(a: Record<string, Address>, deployBlock: number) {
  const rows: [string, string][] = [
    ['USDC (real, fork)', a.usdc as string],
    ['SPDL (MockERC20)', a.spdl as string],
    ['SpindleRegistry', a.registry as string],
    ['SpindleStaking', a.staking as string],
    ['SpindleClaims', a.claims as string],
    ['BuyerVault', a.vault as string],
    ['RelayStubDepository', a.relayStub as string],
    ['Deploy block', String(deployBlock)],
    ['Admin / house owner (acct 0)', account(0).address],
    ['Keeper (acct 1)', account(1).address],
    ['Guardian/slasher/treasury (acct 2)', account(2).address],
    ['Claims root cosigner (acct 10)', account(10).address],
    ['Test users (acct 3-9)', `${ALL_ACCOUNTS[3]?.address} .. ${ALL_ACCOUNTS[9]?.address}`],
    ['Anvil RPC', ANVIL_URL],
    ['API', 'http://127.0.0.1:7200 (https://ascsuqqaav.mycoin.wtf)'],
    ['izipay mock', 'http://127.0.0.1:7290'],
    ['Postgres / Redis', '127.0.0.1:7232 / 127.0.0.1:7279'],
  ];
  const w = Math.max(...rows.map((r) => r[0].length));
  console.log(`\n${rows.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`).join('\n')}\n`);
  console.log(
    '  Restart api/worker to pick up changed address env vars: docker compose -f docs/deploy/compose.dev.yml up -d',
  );
}

main()
  .then(() => process.exit(0)) // the stock seeding opens a pooled DB client
  .catch((e) => {
    console.error(`[bootstrap] FAILED: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
