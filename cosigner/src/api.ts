/** ApiReader and the cosignature upload over the Spindle public API. */
import type { Hex } from 'viem';
import type { Leaf } from './merkle';
import { type ApiReader, type PendingApproval, parsePending, parseTreeDump } from './verify';

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface SpindleApi extends ApiReader {
  submit(epoch: bigint, signature: Hex): Promise<void>;
}

export function httpApi(baseUrl: string, fetchFn: Fetch = (u, i) => fetch(u, i)): SpindleApi {
  const base = baseUrl.replace(/\/+$/, '');
  const get = async (path: string) => {
    const res = await fetchFn(`${base}${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    return res;
  };
  return {
    async pending(): Promise<PendingApproval | null> {
      const res = await get('/v1/epochs/pending-approval');
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`pending-approval answered ${res.status}`);
      return parsePending(await res.json());
    },
    async treeLeaves(epoch: bigint): Promise<Leaf[]> {
      const res = await get(`/v1/epochs/${epoch}/tree`);
      if (!res.ok) throw new Error(`tree of epoch ${epoch} answered ${res.status}`);
      return parseTreeDump(await res.json());
    },
    async submit(epoch: bigint, signature: Hex): Promise<void> {
      const res = await fetchFn(`${base}/v1/epochs/${epoch}/cosignature`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ signature }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok)
        throw new Error(`cosignature upload answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    },
  };
}
