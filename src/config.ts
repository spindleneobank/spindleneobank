import { APP_CHAIN_ID, APP_RPC_URL, KNOWN } from '@spindle/shared/chain';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );
const boolean = (defaultValue: boolean) =>
  z
    .enum(['true', 'false'])
    .default(String(defaultValue) as 'true' | 'false')
    .transform((value) => value === 'true');
const positiveInt = (defaultValue: number) => z.coerce.number().int().positive().default(defaultValue);
const nonnegativeInt = (defaultValue: number) => z.coerce.number().int().nonnegative().default(defaultValue);
const intString = (defaultValue: string) => z.string().regex(/^\d+$/).default(defaultValue);
const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/, 'lowercase 0x address')
  .optional()
  .or(z.literal('').transform(() => undefined));
/** Like `address`, but empty or unset falls back to a known default. */
const addressOr = (fallback: string) =>
  z
    .union([z.string().regex(/^0x[0-9a-f]{40}$/, 'lowercase 0x address'), z.literal('')])
    .default('')
    .transform((value) => value || fallback.toLowerCase());
const addressList = csv.pipe(z.array(z.string().regex(/^0x[0-9a-f]{40}$/)));
const hexKey32 = z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/);
const optionalHexKey32 = z.union([hexKey32, z.literal('')]).default('');
/** Full git object id (SHA-1 or SHA-256), lowercased. Anything else becomes null instead of failing startup. */
const gitObjectId = z
  .string()
  .optional()
  .transform((value) => {
    const id = value?.trim().toLowerCase();
    return id && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) ? id : null;
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  ROLE: z.enum(['api', 'worker', 'migrate']).default('api'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  /** Free-text release label shown by /v1/health. */
  APP_VERSION: z.string().default('0.0.0'),
  /**
   * Source commit and git tree hash of the build, set by the release (docs/deploy). Shown by /v1/health. The public
   * mirror re-signs commits, so its commit hashes differ; the tree hash is the same and links the deploy to it.
   */
  BUILD_COMMIT: gitObjectId,
  BUILD_TREE: gitObjectId,
  DATABASE_URL: z.string().min(1).default('postgres://spindle:spindle@localhost:7232/spindle'),
  TEST_DATABASE_URL: z.string().default(''),
  REDIS_URL: z.string().min(1).default('redis://localhost:7279'),

  PUBLIC_API_URL: z.string().default('http://localhost:7200'),
  PUBLIC_APP_URL: z.string().default('http://localhost:7000'),
  CORS_ORIGINS: csv,
  COOKIE_DOMAIN: z.string().default(''),
  COOKIE_SECURE: boolean(false),
  SIWE_ALLOWED_DOMAINS: csv,

  /** Chain the app talks to: Elysium (99901) in prod, 31337 on the local anvil fork. */
  CHAIN_ID: z.coerce.number().int().positive().default(APP_CHAIN_ID),
  /** Real chain used for Relay quotes; stays 99901 even when CHAIN_ID is the dev fork. */
  RELAY_ORIGIN_CHAIN_ID: z.coerce.number().int().positive().default(APP_CHAIN_ID),
  RPC_URLS: csv,
  ALCHEMY_API_KEYS: csv,
  /** Alchemy network slug for ALCHEMY_API_KEYS: https://<network>.g.alchemy.com/v2/<key>. */
  ALCHEMY_NETWORK: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .default('elysium-mainnet'),
  PUBLIC_RPC_URL: z.string().default(APP_RPC_URL),
  USDC_ADDRESS: addressOr(KNOWN.USDC),
  PERMIT2_ADDRESS: address,
  SPDL_ADDRESS: address,
  REGISTRY_ADDRESS: address,
  STAKING_ADDRESS: address,
  CLAIMS_ADDRESS: address,
  /**
   * Independent root cosigner (`cosigner/`). Set: roots are posted with the 4-argument postRoot and only once the
   * cosigner's EIP-712 RootApproval is stored. Empty: legacy 3-argument postRoot (SpindleClaims without a cosigner).
   */
  COSIGNER_ADDRESS: address,
  VAULT_ADDRESS: address,
  /** ERC-8004 identity registry. Empty: identity linking is off (the registry is not deployed on every chain). */
  ERC8004_IDENTITY_ADDRESS: address,
  UNISWAP_V3_FACTORY: address,
  UNISWAP_V3_QUOTER: address,
  UNISWAP_V3_ROUTER: address,
  TREASURY_ADDRESS: address,
  HOUSE_OWNER_ADDRESS: address,
  /**
   * Keeper hot key. Only the worker role keeps it (it signs postRoot and settle); every other role drops it at load.
   * Production: set it for the worker service only.
   */
  KEEPER_PRIVATE_KEY: optionalHexKey32,
  /** Keeper address, for the roles that only read its balance or estimate gas from it. Derived from the key if unset. */
  KEEPER_ADDRESS: address,
  DEPLOY_BLOCK: nonnegativeInt(0),
  /**
   * Blocks the indexer stays behind the head. Elysium makes ~10 blocks/s, so 150 is ~15 s (about one indexer
   * poll). See CONFIRMATIONS in the indexer for why this is enough.
   */
  INDEXER_CONFIRMATIONS: nonnegativeInt(150),
  /** Blocks per eth_getLogs request (~8 min of Elysium blocks); halved automatically on range or result limits. */
  LOG_CHUNK: positiveInt(5000),

  RELAY_API_URL: z.string().default('https://api.relay.link'),
  RELAY_API_KEY: z.string().default(''),
  RELAY_MODE: z.enum(['live', 'stub']).default('live'),
  RELAY_STUB_ADDRESS: address,
  /**
   * Contracts a live Relay quote may have the user call or approve, besides USDC. Anything else is refused.
   * Default: chain 99901's depository, ERC-20 routers and approval proxies from api.relay.link/chains (2026-12-01).
   */
  RELAY_ALLOWED_TARGETS: z
    .string()
    .default(
      '0x4cd00e387622c35bddb9b4c962c136462338bc31,0x0729e2a4716d9f7dd17858d5d504426d228697f7,0x5567954cd026cebfe486062cb75848e0f1c12e58,0xb92fe925dc43a0ecde6c8b1a2709c170ec4fff4f,0xccc88a9d1b4ed6b0eaba998850414b24f1c315be',
    ),
  /**
   * Solver addresses a stock trade's Relay order may name (comma-separated). Default: the solver every live quote
   * named on 2026-12-01. Set it to the new address if Relay rotates its solver, or to an empty string to accept any.
   */
  RELAY_SOLVERS: z
    .string()
    .default('0xf70da97812cb96acdf810712aa562db8dfa3dbef')
    .transform((v) =>
      v
        .split(',')
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean),
    ),
  /** Relay chain names a stock trade's solver may settle on (comma-separated; default `base`, empty accepts any). */
  RELAY_SOLVER_CHAINS: z
    .string()
    .default('base')
    .transform((v) =>
      v
        .split(',')
        .map((a) => a.trim())
        .filter(Boolean),
    ),
  IZIPAY_MODE: z.enum(['mock', 'live']).default('mock'),
  IZIPAY_LIVE_WRITES: boolean(false),
  IZIPAY_RATE_BUDGET_PER_MIN: positiveInt(30),
  IZIPAY_BASE_URL: z.string().default(''),
  IZIPAY_API_KEY: z.string().default(''),
  IZIPAY_API_SECRET: z.string().default(''),
  IZIPAY_WEBHOOK_SECRET: z.string().default(''),
  IZIPAY_ACCOUNT_REF: z.string().default('primary'),
  IZIPAY_WEBHOOK_URL: z.string().default(''),
  CARD_DATA_ENC_KEY: optionalHexKey32,

  /** false: every stock surface is off (list empty, quote/buy/sell answer 409 STOCKS_DISABLED, jobs skip). */
  STOCKS_ENABLED: boolean(true),
  /** RPC URLs for the stocks chain, tried in order. Empty: its public RPC. */
  STOCKS_RPC_URLS: csv,
  /** Largest gap between a pool's spot price and its 30-minute TWAP at which a swap is still quoted, in bps. */
  STOCK_MAX_TWAP_DEVIATION_BPS: positiveInt(500),
  /** Believe cf-connecting-ip and x-forwarded-for from loopback or private peers. false: socket address only. */
  TRUST_PROXY: boolean(true),
  /**
   * Push alert channels: a webhook (Slack or Discord style) and/or Telegram chats via TELEGRAM_BOT_TOKEN. Every
   * configured channel gets each alert. Production refuses to start without at least one.
   */
  ALERT_WEBHOOK_URL: z.string().default(''),
  /** Telegram chat ids for alerts, comma-separated (numeric ids, `-100…` for groups/channels, or `@channel`). */
  ALERT_TELEGRAM_CHAT_ID: csv.pipe(z.array(z.string().regex(/^(-?\d+|@[A-Za-z0-9_]{5,})$/))),
  /** Bot that sends the Telegram alerts (Bot API token). */
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  /** A single claim above this raises an alert, in USDC micros. */
  ALERT_LARGE_CLAIM_MICROS: intString('1000000000'),
  /** Must equal SpindleClaims.epochSeconds() (the worker checks it at start). */
  EPOCH_SECONDS: positiveInt(3600),
  /** Must equal SpindleClaims.claimDelay(): when a posted root becomes claimable and stops being vetoable. */
  CLAIM_DELAY_SECONDS: positiveInt(3600),
  CLAIM_MIN_USDC_MICROS: intString('10000000'),
  X402_ENABLED: boolean(true),
  X402_MIN_SURCHARGE_MICROS: intString('5000'),
  X402_MAX_UNSETTLED_MICROS: intString('20000000'),
  /** Unsettled x402 exposure across all payers: per-payer limits alone can be farmed with fresh addresses. */
  X402_MAX_GLOBAL_UNSETTLED_MICROS: intString('500000000'),
  X402_MAX_OPENS_PER_IP_DAY: positiveInt(500),
  /** Unsettled credit for a wallet that has settled nothing yet. Enough for a first small job, and all it can default on. */
  X402_NEW_PAYER_CREDIT_MICROS: intString('50000'),
  /** Extra credit per settled micro, in bps. Must stay under 2000: see `creditPerSettledBps`. */
  X402_CREDIT_PER_SETTLED_BPS: z.coerce.number().int().min(0).max(1999).default(1000),
  X402_MAX_NEW_PAYERS_PER_IP_DAY: positiveInt(5),
  KEEPER_MIN_NATIVE_WEI: intString('200000000000000000'),
  KEEPER_CRITICAL_NATIVE_WEI: intString('20000000000000000'),
  /** Key of the gas token in Hyperliquid's allMids answer. */
  NATIVE_PRICE_SYMBOL: z.string().min(1).default('HYPE'),
  HYPERLIQUID_API_URL: z.string().default('https://api.hyperliquid.xyz'),
  TREES_DIR: z.string().default('data/trees'),
  TOKENIZER_CACHE_DIR: z.string().default('data/tokenizers'),
  ADMIN_ADDRESSES: addressList,
  JOB_TIMEOUT_MS: positiveInt(120000),
  /** Where `bun run node:dist` wrote the node installers and docker build contexts that the API serves. */
  NODE_DIST_DIR: z.string().default('data/node-dist'),
  /** Optional comma-separated model list added as `--models` to the generated install command (dev: the smallest model). */
  NODE_MODELS: z.string().optional(),
  MIN_AGENT_VERSION: z.string().default('0.1.0'),
  CANARY_RATE_BPS: nonnegativeInt(200),
  /** Private JSONL prompt corpus, kept outside the repo. Required for a production worker. */
  CANARY_CORPUS_PATH: z.string().default(''),
  /** Share of paid open-lane jobs re-run on the house node and compared, in basis points. */
  SHADOW_RATE_BPS: z.coerce.number().int().min(0).max(10_000).default(500),
  /** false: shadow results are stored for review but have no effect on the node. */
  SHADOW_ENFORCE: boolean(true),
  /** Minimum embedding cosine between a node's chat answer and the house node's. */
  SHADOW_CHAT_COSINE_MIN: z.coerce.number().min(0).max(1).default(0.65),
  SHADOW_EMBED_MODEL: z.string().default('nomic-embed-text'),
  SEALED_LANE_ENABLED: boolean(false),
  /** Availability floor start (YYYY-MM-DD, UTC). Empty = floor disabled. */
  FLOOR_START_DATE: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** Total floor budget per epoch at day 0, USDC micros (placeholder, owner approval needed). */
  FLOOR_EPOCH_BUDGET_MICROS: intString('2000000'),
  /** Max floor payment per node per epoch, USDC micros. */
  FLOOR_NODE_CAP_MICROS: intString('20000'),
  FLOOR_DAYS: positiveInt(90),
});

export type Env = z.infer<typeof envSchema>;

const SECRET_KEYS = [
  'KEEPER_PRIVATE_KEY',
  'RELAY_API_KEY',
  'IZIPAY_API_KEY',
  'IZIPAY_API_SECRET',
  'IZIPAY_WEBHOOK_SECRET',
  'CARD_DATA_ENC_KEY',
  'ALCHEMY_API_KEYS',
  'TELEGRAM_BOT_TOKEN',
] as const;

type SecretKey = (typeof SECRET_KEYS)[number];
export type Secrets = Readonly<Pick<Env, SecretKey>>;
export type Config = Readonly<Omit<Env, SecretKey>>;

export class ConfigError extends Error {
  constructor(
    public readonly variables: string[],
    reason?: string,
  ) {
    super(`Invalid backend configuration: ${variables.join(', ')}${reason ? ` (${reason})` : ''}`);
  }
}

/** True when at least one push alert channel can deliver. */
export function hasAlertChannel(
  env: Pick<Env, 'ALERT_WEBHOOK_URL' | 'ALERT_TELEGRAM_CHAT_ID' | 'TELEGRAM_BOT_TOKEN'>,
) {
  return (
    Boolean(env.ALERT_WEBHOOK_URL) ||
    (env.ALERT_TELEGRAM_CHAT_ID.length > 0 && Boolean(env.TELEGRAM_BOT_TOKEN))
  );
}

/**
 * Settles the keeper key and address: the address comes from KEEPER_ADDRESS or the key (they must agree), and only the
 * worker role keeps the key. Returns warnings for the caller to log (the logger depends on this module).
 */
function settleKeeper(parsed: Env): string[] {
  const key = parsed.KEEPER_PRIVATE_KEY;
  if (!key) return [];
  let derived: string;
  try {
    derived = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex).address.toLowerCase();
  } catch {
    throw new ConfigError(['KEEPER_PRIVATE_KEY']);
  }
  if (parsed.KEEPER_ADDRESS && parsed.KEEPER_ADDRESS !== derived)
    throw new ConfigError(['KEEPER_ADDRESS'], 'does not match KEEPER_PRIVATE_KEY');
  parsed.KEEPER_ADDRESS = derived;
  if (parsed.ROLE === 'worker') return [];
  parsed.KEEPER_PRIVATE_KEY = '';
  return parsed.ROLE === 'api' && parsed.NODE_ENV === 'production'
    ? [
        'KEEPER_PRIVATE_KEY is set for the api role: it is ignored here, but remove it from the api service env and set KEEPER_ADDRESS instead',
      ]
    : [];
}

/**
 * Parses env and splits secrets from config. Throws ConfigError carrying variable names only. `warnings` are
 * settings that work but should be changed.
 */
export function loadConfig(env: Record<string, string | undefined>): {
  config: Config;
  secrets: Secrets;
  warnings: string[];
} {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError([...new Set(result.error.issues.map((i) => String(i.path[0] ?? 'environment')))]);
  }
  const parsed = result.data;
  if (parsed.NODE_ENV === 'production' && !hasAlertChannel(parsed)) {
    throw new ConfigError(
      parsed.ALERT_TELEGRAM_CHAT_ID.length > 0
        ? ['TELEGRAM_BOT_TOKEN']
        : ['ALERT_WEBHOOK_URL', 'ALERT_TELEGRAM_CHAT_ID'],
      'production needs an alert channel: a webhook, or Telegram chat ids plus TELEGRAM_BOT_TOKEN',
    );
  }
  const warnings = settleKeeper(parsed);
  const secrets = {} as Record<string, unknown>;
  const rest: Record<string, unknown> = { ...parsed };
  for (const key of SECRET_KEYS) {
    secrets[key] = parsed[key];
    delete rest[key];
  }
  return { config: Object.freeze(rest) as Config, secrets: Object.freeze(secrets) as Secrets, warnings };
}

function loadOrExit() {
  try {
    const loaded = loadConfig(process.env);
    // only the worker signs keeper txs; keep the key out of this process's environment as well
    if (loaded.config.ROLE !== 'worker') delete process.env.KEEPER_PRIVATE_KEY;
    return loaded;
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const loaded = loadOrExit();
export const config: Config = loaded.config;
export const secrets: Secrets = loaded.secrets;
/** Settings that work but should be changed; the entrypoints log them at start. */
export const configWarnings: readonly string[] = loaded.warnings;
