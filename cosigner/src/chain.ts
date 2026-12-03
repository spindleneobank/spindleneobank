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

export function rpcChain(rpcUrl: string, claims: Address): ChainReader {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 15_000, retryCount: 2 }) });
  let head: Promise<{ number: bigint; timestamp: bigint }> | undefined;
  const block = () => {
    head ??= client.getBlock({ blockTag: 'latest' }).then((b) => {
      if (b.number === null) throw new Error('latest block has no number');
      return { number: b.number, timestamp: b.timestamp };
    });
    return head;
  };
  const read = async <T>(
    functionName: string,
    args: readonly unknown[] = [],
    address: Address = claims,
  ): Promise<T> =>
    (await client.readContract({
      address,
      abi: claimsAbi,
      functionName,
      args,
      blockNumber: (await block()).number,
    } as never)) as T;
  return {
    chainId: () => client.getChainId(),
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
