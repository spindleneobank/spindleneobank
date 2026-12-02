import { APP_CHAIN_ID, KNOWN } from '@spindle/shared/chain';
import { config } from '../config';
import { cardSettings } from '../modules/cards/settings';
import { relayDeps } from '../modules/relay/client';
import { sendAlert } from './alerts';
import { AppError } from './errors';
import { logger } from './logger';
import { getRedis } from './redis';

const CACHE_KEY = 'price:native-usd-micros';
const LAST_GOOD_KEY = 'price:native-usd-micros:last-good';
const CACHE_TTL_MS = 60_000;
/** With no source answering for this long the price is unknown (x402 then stays off). */
export const NATIVE_PRICE_MAX_STALE_MS = 10 * 60_000;
export const NATIVE_PRICE_MAX_DIVERGENCE_BPS = 500n;
const MIN_MICROS = 500_000n; // $0.50
const MAX_MICROS = 10_000n * 1_000_000n; // $10,000
const TIMEOUT_MS = 5000;
const ZERO = '0x0000000000000000000000000000000000000000';
/** A fixed address with no meaning: Relay prices a quote without holding funds. */
const DUMMY_USER = '0x000000000000000000000000000000000000dEaD';

/** "69.4123" -> 69412300n micros (no float math). Null when not a plain positive decimal. */
export function decimalToMicros(s: unknown): bigint | null {
  if (typeof s !== 'string') return null;
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(s.trim());
  if (!m) return null;
  const frac = (m[2] ?? '').slice(0, 6).padEnd(6, '0');
  return BigInt(m[1] as string) * 1_000_000n + BigInt(frac);
}

export function inBounds(micros: bigint | null): micros is bigint {
  return micros !== null && micros >= MIN_MICROS && micros <= MAX_MICROS;
}

/** Hyperliquid mid price (allMids). Null on any failure or out-of-bounds answer. */
export async function readHyperliquidMicros(): Promise<bigint | null> {
  try {
    const res = await nativePriceDeps.fetch(`${config.HYPERLIQUID_API_URL.replace(/\/+$/, '')}/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown> | null;
    const micros = decimalToMicros(body?.[config.NATIVE_PRICE_SYMBOL]);
    return inBounds(micros) ? micros : null;
  } catch {
    return null;
  }
}

/** Relay quote for 1 native token -> USDC on the app chain (net of its fees, so it reads slightly low). */
export async function readRelayMicros(): Promise<bigint | null> {
  try {
    const res = await nativePriceDeps.relayFetch(`${cardSettings.relayApiUrl}/quote`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cardSettings.relayApiKey ? { 'x-api-key': cardSettings.relayApiKey } : {}),
      },
      body: JSON.stringify({
        user: DUMMY_USER,
        originChainId: APP_CHAIN_ID,
        originCurrency: ZERO,
        destinationChainId: APP_CHAIN_ID,
        destinationCurrency: KNOWN.USDC,
        amount: (10n ** 18n).toString(),
        tradeType: 'EXACT_INPUT',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { details?: { currencyOut?: { amount?: unknown } } } | null;
    const raw = body?.details?.currencyOut?.amount;
    if (typeof raw !== 'string' || !/^\d{1,20}$/.test(raw)) return null;
    const micros = BigInt(raw); // USDC has 6 decimals: raw units are micros
    return inBounds(micros) ? micros : null;
  } catch {
    return null;
  }
}

type Stored = { micros: string; at: number };

export const nativePriceDeps = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  relayFetch: (url: string, init: RequestInit): Promise<Response> => relayDeps.fetch(url, init),
  now: () => Date.now(),
  alert: sendAlert,
  /** Shared store (Redis); failures are ignored by the caller. */
  store: {
    get: async (key: string): Promise<string | null> => getRedis().get(key),
    set: async (key: string, value: string, ttlSec: number): Promise<void> => {
      await getRedis().set(key, value, 'EX', ttlSec);
    },
  },
};

async function load(key: string): Promise<Stored | null> {
  try {
    const raw = await nativePriceDeps.store.get(key);
    if (!raw) return null;
    const v = JSON.parse(raw) as Stored;
    return /^\d+$/.test(v.micros) && Number.isFinite(v.at) ? v : null;
  } catch {
    return null;
  }
}

async function save(key: string, value: Stored, ttlSec: number): Promise<void> {
  try {
    await nativePriceDeps.store.set(key, JSON.stringify(value), ttlSec);
  } catch {
    // cache is best-effort
  }
}

export function divergenceBps(a: bigint, b: bigint): bigint {
  const diff = a > b ? a - b : b - a;
  return (diff * 10_000n) / (a < b ? a : b);
}

/**
 * USDC micros per 1 native token (HYPE). Hyperliquid first, Relay as the fallback, cached 60 s. When both answer
 * and differ by more than 5% the primary is used and an alert is raised. When neither has answered for 10 min the
 * price is unknown and this throws (consumers catch it: x402 turns off, as it always did without a price).
 */
export async function getNativeUsdMicros(): Promise<bigint> {
  const now = nativePriceDeps.now();
  const cached = await load(CACHE_KEY);
  if (cached && now - cached.at < CACHE_TTL_MS && now >= cached.at) return BigInt(cached.micros);

  const [primary, fallback] = await Promise.all([readHyperliquidMicros(), readRelayMicros()]);
  if (
    primary !== null &&
    fallback !== null &&
    divergenceBps(primary, fallback) > NATIVE_PRICE_MAX_DIVERGENCE_BPS
  ) {
    void nativePriceDeps.alert(
      'oracle:native-price-divergence',
      'warning',
      `${config.NATIVE_PRICE_SYMBOL} price sources differ by more than 5%: using the primary`,
      { primaryMicros: primary.toString(), fallbackMicros: fallback.toString() },
    );
  }
  const value = primary ?? fallback;
  if (value !== null) {
    const rec: Stored = { micros: value.toString(), at: now };
    await Promise.all([
      save(CACHE_KEY, rec, CACHE_TTL_MS / 1000),
      save(LAST_GOOD_KEY, rec, NATIVE_PRICE_MAX_STALE_MS / 1000),
    ]);
    return value;
  }
  const last = await load(LAST_GOOD_KEY);
  if (last && now - last.at < NATIVE_PRICE_MAX_STALE_MS) {
    logger.warn({ ageMs: now - last.at }, 'native price sources unavailable: using the last good value');
    return BigInt(last.micros);
  }
  throw new AppError('UPSTREAM_UNAVAILABLE', 'native price unavailable', 503);
}
