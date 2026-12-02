import { z } from 'zod';
import { AppError } from '../../lib/errors';
import { cardSettings } from '../cards/settings';

const Currency = z
  .object({ amount: z.string().regex(/^\d+$/), amountUsd: z.string().optional() })
  .passthrough();
const Item = z.object({
  data: z
    .object({ to: z.string(), data: z.string(), value: z.string().default('0'), chainId: z.number().int() })
    .passthrough(),
  check: z.object({ endpoint: z.string(), method: z.string().optional() }).optional(),
});
const StepShape = z.object({ id: z.string(), kind: z.string(), items: z.array(Item).min(1) }).passthrough();
/** `/quote/v3` flattens a step (`data` and `check` sit on the step); older endpoints nest them in `items`. */
const Step = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object') return raw;
  const s = raw as Record<string, unknown>;
  if (Array.isArray(s.items) || !s.data) return raw;
  const { data, check, ...rest } = s;
  return { ...rest, items: [{ data, ...(check ? { check } : {}) }] };
}, StepShape);
export const RelayQuoteResponse = z
  .object({
    requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    steps: z.array(Step as unknown as z.ZodType<z.infer<typeof StepShape>>).min(1),
    fees: z.record(z.string(), z.object({ amountUsd: z.string().optional() }).passthrough()).default({}),
    details: z
      .object({
        currencyIn: Currency,
        currencyOut: Currency,
        timeEstimate: z.number().optional(),
      })
      .passthrough(),
  })
  .passthrough();
export type RelayQuote = z.infer<typeof RelayQuoteResponse>;

/** One call Relay runs on the destination chain after the funds arrive (cross-chain call execution). */
export type DestinationCall = { to: string; data: string; value: string };

export type QuoteParams = {
  user: string;
  recipient: string;
  originChainId: number;
  originCurrency: string;
  destinationChainId: number;
  destinationCurrency: string;
  amount: string;
  /** Default EXACT_OUTPUT. */
  tradeType?: 'EXACT_OUTPUT' | 'EXACT_INPUT';
  /** Calls executed on the destination chain, in order, with the funds delivered to `recipient`. */
  txs?: DestinationCall[];
  /** Gas limit for all `txs` together on the destination chain. */
  txsGasLimit?: number;
  /** Add native gas on the destination chain for the recipient (fixed ~$2 unless `topupGasAmount`). */
  topupGas?: boolean;
  /** USD with 6 decimals (1000000 = $1); only used with `topupGas`; Relay caps it at $10. */
  topupGasAmount?: string;
  /** Where Relay returns the funds on the ORIGIN chain when the request fails. Without it Relay sends no refund. Default: `user`. */
  refundTo?: string;
  /** Ask for `protocol.v2` (order id and order data) so the quote can be checked locally (see `order-id.ts`). */
  includeProtocolData?: boolean;
};

export const relayDeps = { fetch: (input: string, init?: RequestInit) => fetch(input, init) };

function headers(): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(cardSettings.relayApiKey ? { 'x-api-key': cardSettings.relayApiKey } : {}),
  };
}

/** Maps a Relay error body to our error codes. */
function mapError(_status: number, body: unknown): AppError {
  const b = (body && typeof body === 'object' ? body : {}) as { errorCode?: string; message?: string };
  const code = String(b.errorCode ?? '');
  const message = String(b.message ?? '');
  if (code === 'INSUFFICIENT_LIQUIDITY' || /insufficient liquidity/i.test(message)) {
    return new AppError(
      'INSUFFICIENT_LIQUIDITY',
      'Temporarily unavailable: try a smaller amount or try again later.',
    );
  }
  if (code === 'INVALID_RECIPIENT' || code === 'INVALID_ADDRESS' || /invalid recipient/i.test(message)) {
    return new AppError('VALIDATION', 'The payment address was rejected by the bridge.', 400, {
      code: 'INVALID_RECIPIENT',
    });
  }
  return new AppError(
    'UPSTREAM_UNAVAILABLE',
    'The bridge is temporarily unavailable. Try again shortly.',
    502,
  );
}

async function post(path: string, payload: unknown): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await relayDeps.fetch(`${cardSettings.relayApiUrl}${path}`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw mapError(0, null);
  }
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

export type QuoteEndpoint = 'v3' | 'v2' | 'v1';

/** `/quote/v3` needs an API key; `/quote/v2` and `/quote` are deprecated (retired 2027-02-23) and kept as fallbacks. */
function quotePaths(): (readonly [string, QuoteEndpoint])[] {
  const legacy = [
    ['/quote/v2', 'v2'],
    ['/quote', 'v1'],
  ] as const;
  return cardSettings.relayApiKey ? [['/quote/v3', 'v3'], ...legacy] : [...legacy];
}

/** Quote (EXACT_OUTPUT unless `tradeType` says otherwise), optionally with destination calls, gas top-up and a refund address. */
export async function quote(params: QuoteParams): Promise<{ quote: RelayQuote; endpoint: QuoteEndpoint }> {
  const { txs, txsGasLimit, topupGas, topupGasAmount, refundTo, tradeType, includeProtocolData, ...base } =
    params;
  const payload = {
    ...base,
    tradeType: tradeType ?? 'EXACT_OUTPUT',
    refundTo: refundTo ?? params.user,
    ...(txs?.length ? { txs, ...(txsGasLimit ? { txsGasLimit } : {}) } : {}),
    ...(topupGas ? { topupGas: true, ...(topupGasAmount ? { topupGasAmount } : {}) } : {}),
    ...(includeProtocolData ? { includeProtocolData: true } : {}),
  };
  let lastError: AppError | null = null;
  for (const [path, endpoint] of quotePaths()) {
    const { status, body } = await post(path, payload);
    if (status >= 200 && status < 300) {
      const parsed = RelayQuoteResponse.safeParse(body);
      if (parsed.success) return { quote: parsed.data, endpoint };
      lastError = mapError(0, null);
      continue;
    }
    // A definite business error (liquidity, recipient) is final; only 404 / shape problems fall back.
    const mapped = mapError(status, body);
    if (status !== 404 && mapped.code !== 'UPSTREAM_UNAVAILABLE') throw mapped;
    lastError = mapped;
    if (status !== 404 && status < 500 && status !== 401) break;
  }
  throw lastError ?? mapError(0, null);
}

export type RelayStatusResult = 'pending' | 'success' | 'refund' | 'failure';

export type RelayRequestState =
  | 'waiting'
  | 'depositing'
  | 'pending'
  | 'submitted'
  | 'success'
  | 'failure'
  | 'refund'
  | 'unknown';

/** What Relay knows about one request. For multi-chain requests `txHashes` are on `destinationChainId`, `inTxHashes` on `originChainId`. */
export type RelayRequest = {
  state: RelayRequestState;
  /** `success` and `refund` are final; `failure` is not (Relay retries or refunds), unless `refundFailReason` is set. */
  final: boolean;
  inTxHashes: string[];
  txHashes: string[];
  originChainId?: number;
  destinationChainId?: number;
  failReason?: string;
  refundFailReason?: string;
};

const REQUEST_STATES: RelayRequestState[] = [
  'waiting',
  'depositing',
  'pending',
  'submitted',
  'success',
  'failure',
  'refund',
];

/** `GET /intents/status/v3?requestId=` in full (no API key needed). A request Relay has not seen yet is `waiting`. */
export async function trackRequest(requestId: string): Promise<RelayRequest> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new AppError('VALIDATION', 'Invalid request id.');
  let body: Record<string, unknown>;
  try {
    const res = await relayDeps.fetch(
      `${cardSettings.relayApiUrl}/intents/status/v3?requestId=${requestId}`,
      { headers: headers(), signal: AbortSignal.timeout(10_000) },
    );
    if (res.status === 404) return { state: 'waiting', final: false, inTxHashes: [], txHashes: [] };
    if (!res.ok) throw new Error(`status ${res.status}`);
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'Bridge status is temporarily unavailable.');
  }
  const raw = String(body.status ?? '').toLowerCase() as RelayRequestState;
  const state = REQUEST_STATES.includes(raw) ? raw : 'unknown';
  const hashes = (v: unknown) =>
    Array.isArray(v) ? v.filter((h): h is string => typeof h === 'string') : [];
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const refundFailReason = str(body.refundFailReason);
  return {
    state,
    final: state === 'success' || state === 'refund' || (state === 'failure' && Boolean(refundFailReason)),
    inTxHashes: hashes(body.inTxHashes),
    txHashes: hashes(body.txHashes),
    originChainId: num(body.originChainId),
    destinationChainId: num(body.destinationChainId),
    failReason: str(body.failReason),
    refundFailReason,
  };
}

/** A path on the Relay API. Joined onto its URL with our API key attached, so it must not be able to leave that host. */
export const isRelayPath = (p: string): boolean => /^\/(?![/\\])[^@\s]*$/.test(p);

/** `GET /intents/status/v3?requestId=`, falling back to the quote's `check.endpoint`. */
export async function status(requestId: string, checkEndpoint?: string): Promise<RelayStatusResult> {
  const paths = [
    `/intents/status/v3?requestId=${requestId}`,
    ...(checkEndpoint && isRelayPath(checkEndpoint) ? [checkEndpoint] : []),
  ];
  for (const path of paths) {
    try {
      const res = await relayDeps.fetch(`${cardSettings.relayApiUrl}${path}`, {
        headers: headers(),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`status ${res.status}`);
      const body = (await res.json()) as { status?: string };
      const s = String(body.status ?? '').toLowerCase();
      if (s === 'success') return 'success';
      if (s === 'refund' || s === 'refunded') return 'refund';
      if (s === 'failure' || s === 'failed') return 'failure';
      return 'pending';
    } catch {
      throw new AppError('UPSTREAM_UNAVAILABLE', 'Bridge status is temporarily unavailable.');
    }
  }
  return 'pending';
}
