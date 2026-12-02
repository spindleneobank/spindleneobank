import { chainFor, MULTICALL3 } from '@spindle/shared/chain';
import { defineChain } from 'viem';
import { env } from './env';

export { env } from './env';
export { MULTICALL3 };

/**
 * The app chain: Elysium (99901) in prod; in dev the RPC points at the anvil fork, which uses chain id 31337.
 * Name and native currency (HYPE on both) come from the shared chain definition; RPC and explorer from the env.
 */
export const chain = defineChain({
  ...chainFor(env.chainId),
  rpcUrls: { default: { http: [env.rpcUrl] } },
  blockExplorers: { default: { name: 'Explorer', url: env.explorerUrl } },
});

export const explorerTx = (hash: string) => `${env.explorerUrl}/tx/${hash}`;
export const explorerAddress = (address: string) => `${env.explorerUrl}/address/${address}`;
