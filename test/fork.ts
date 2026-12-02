/**
 * Fork health probe for integration tests that read upstream (Elysium) state through the anvil fork. When the
 * upstream RPC is unreachable or no longer serves the pinned block, unseeded slots fail; those suites skip instead
 * of failing. (The public Elysium RPC is an archive node, so a healthy fork stays healthy.)
 */
import { KNOWN } from '../src/shared/chain';

const USDC = KNOWN.USDC;
const PERMIT2 = KNOWN.PERMIT2;

async function call(url: string, method: string, params: unknown[], ms: number): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(ms),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** True when the fork answers, has code at known upstream contracts and can read an unseeded upstream slot. */
export async function forkHealthy(
  url = process.env.ANVIL_URL ?? process.env.RPC_URLS?.split(',')[0] ?? 'http://127.0.0.1:7245',
  timeoutMs = 4000,
): Promise<boolean> {
  try {
    for (const addr of [USDC, PERMIT2]) {
      const code = (await call(url, 'eth_getCode', [addr, 'latest'], timeoutMs)) as string;
      if (!code || code === '0x') return false;
    }
    const rnd = `${'0'.repeat(24)}${crypto.randomUUID().replaceAll('-', '').padEnd(40, '0').slice(0, 40)}`;
    await call(url, 'eth_call', [{ to: USDC, data: `0x70a08231${rnd}` }, 'latest'], timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/** True when the fork has contract code at `address` (e.g. the stock tokens, which live on another chain). */
export async function forkHasCode(
  address: string,
  url = process.env.ANVIL_URL ?? process.env.RPC_URLS?.split(',')[0] ?? 'http://127.0.0.1:7245',
): Promise<boolean> {
  try {
    const code = (await call(url, 'eth_getCode', [address, 'latest'], 4000)) as string;
    return !!code && code !== '0x';
  } catch {
    return false;
  }
}

export const FORK_SKIP_MESSAGE =
  'anvil fork unavailable or missing the contracts this suite needs (upstream state not readable); skipping fork-dependent suite';

/**
 * Align the fork's block time with the wall clock. After evm_revert / evm_increaseTime in other suites the chain can lag
 * (or lead) real time, and API-signed windows (x402 validAfter/deadline) are computed from the wall clock.
 */
export async function syncChainTime(url = process.env.ANVIL_URL ?? 'http://127.0.0.1:7245'): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const latest = (await call(url, 'eth_getBlockByNumber', ['latest', false], 4000)) as { timestamp: string };
  if (Number(latest.timestamp) >= now) return;
  await call(url, 'evm_setNextBlockTimestamp', [now], 4000);
  await call(url, 'evm_mine', [], 4000);
}
