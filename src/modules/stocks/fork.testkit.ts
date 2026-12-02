import { STOCKS_CHAIN_ID } from '@spindle/shared/stocksChain';

async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(4000),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/** `url` when it is an anvil fork of the stocks chain (suites that send transactions need one), else null. */
export async function stocksForkUrl(url: string | undefined): Promise<string | null> {
  if (!url) return null;
  try {
    if (Number(await rpc(url, 'eth_chainId')) !== STOCKS_CHAIN_ID) return null;
    await rpc(url, 'anvil_nodeInfo');
    return url;
  } catch {
    return null;
  }
}

/** True when the stocks chain answers through `url` (read-only suites can use the public RPC). */
export async function stocksChainReachable(url: string): Promise<boolean> {
  try {
    return Number(await rpc(url, 'eth_chainId')) === STOCKS_CHAIN_ID;
  } catch {
    return false;
  }
}
