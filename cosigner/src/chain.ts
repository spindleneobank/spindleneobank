/** ChainReader over JSON-RPC. Every read of one run is pinned to the same block. */
import { type Address, createPublicClient, type Hex, http, parseAbi } from 'viem';
import type { ChainReader } from './verify';

export const claimsAbi = parseAbi([
  'function cosigner() view returns (address)',
  'function lastEpoch() view returns (uint64)',
  'function maxPostedEpoch() view returns (uint64)',
  'function epochSeconds() view returns (uint64)',
  'function roots(uint64 epoch) view returns (bytes32 root, uint256 totalEarned, uint64 postedAt, bool vetoed)',
  'function maxEpochIncrease() view returns (uint256)',
  'function usdc() view returns (address)',
  'function totalClaimed() view returns (uint256)',
  'function rootApprovalDigest(uint64 epoch, bytes32 root, uint256 totalEarned) view returns (bytes32)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/**
 * Keyless public RPCs (Elysium's is Conduit) answer bursts with HTTP 429 and a JSON-RPC error (code -32017), which
 * viem does not retry. Reads therefore go out one at a time, and a rate-limited read is retried here with exponential
 * backoff (delayMs, 2x, 4x …: 0.5 s .. 16 s by default, about 31 s in all, inside the service's 90 s budget).
 */
export const RPC_RETRY = { attempts: 7, delayMs: 500 };

/** True for a rate-limit refusal anywhere in the error's cause chain. */
export function isRateLimited(err: unknown): boolean {
  for (
    let e = err as { status?: number; code?: number; message?: string; cause?: unknown } | undefined;
    e;
  ) {
    if (e.status === 429 || e.code === -32017 || e.code === 429 || /rate limit/i.test(e.message ?? ''))
      return true;
    e = e.cause as typeof e;
  }
  return false;
}

export function rpcChain(rpcUrl: string, claims: Address, retry = RPC_RETRY): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 15_000, retryCount: 2 }) });
  const withBackoff = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= retry.attempts || !isRateLimited(err)) throw err;
        await new Promise((r) => setTimeout(r, retry.delayMs * 2 ** (attempt - 1)));
      }
    }
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(() => withBackoff(fn));
    queue = next.catch(() => undefined);
    return next;
  };
  let head: Promise<{ number: bigint; timestamp: bigint }> | undefined;
  const block = () => {
    head ??= serial(() => client.getBlock({ blockTag: 'latest' })).then((b) => {
      if (b.number === null) throw new Error('latest block has no number');
      return { number: b.number, timestamp: b.timestamp };
    });
    return head;
  };
  const read = async <T>(
    functionName: string,
    args: readonly unknown[] = [],
    address: Address = claims,
  ): Promise<T> => {
    const blockNumber = (await block()).number;
    return (await serial(() =>
      client.readContract({ address, abi: claimsAbi, functionName, args, blockNumber } as never),
    )) as T;
  };
  return {
    chainId: () => serial(() => client.getChainId()),
    cosigner: () => read<Address>('cosigner'),
    lastEpoch: () => read<bigint>('lastEpoch'),
    maxPostedEpoch: () => read<bigint>('maxPostedEpoch'),
    epochSeconds: () => read<bigint>('epochSeconds'),
    blockTimestamp: async () => (await block()).timestamp,
    async root(epoch) {
      const [root, totalEarned, postedAt, vetoed] = await read<readonly [Hex, bigint, bigint, boolean]>(
        'roots',
        [epoch],
      );
      return { root, totalEarned, postedAt, vetoed };
    },
    maxEpochIncrease: () => read<bigint>('maxEpochIncrease'),
    poolBalance: async () => read<bigint>('balanceOf', [claims], await read<Address>('usdc')),
    totalClaimed: () => read<bigint>('totalClaimed'),
    rootApprovalDigest: (epoch, root, totalEarned) =>
      read<Hex>('rootApprovalDigest', [epoch, root, totalEarned]),
  };
}
