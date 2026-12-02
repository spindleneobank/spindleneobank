import { defineChain } from 'viem';

/** Elysium: the chain the app runs on (gas in HYPE, settlement in USDC). */
export const APP_CHAIN_ID = 99901;

/** Chain id of the local anvil fork. MetaMask treats it as a local network and always uses the custom RPC. */
export const LOCAL_FORK_CHAIN_ID = 31337;

export const APP_RPC_URL = 'https://rpc.elysium.kinetiq.xyz';
/**
 * Explorer base for links: `${APP_EXPLORER_URL}/tx/<hash>`, `/address/<addr>`, `/block/<n>` (EIP-3091 paths, checked
 * in a browser 2026-12-01). Its landing page is `/explorer`, and `/explorer/tx/<hash>` redirects to `/tx/<hash>`.
 */
export const APP_EXPLORER_URL = 'https://elysium.kinetiq.xyz';
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;

/** Native gas token. The local fork forks Elysium, so it has the same one. */
export const NATIVE_CURRENCY = { name: 'HYPE', symbol: 'HYPE', decimals: 18 } as const;

export const chainName = (id: number) => (id === LOCAL_FORK_CHAIN_ID ? 'Elysium (local fork)' : 'Elysium');

/** The Elysium definition under the given chain id (the app chain: 99901 in prod, 31337 on the dev fork). */
export const chainFor = (id: number) =>
  defineChain({
    id,
    name: chainName(id),
    nativeCurrency: NATIVE_CURRENCY,
    rpcUrls: { default: { http: [APP_RPC_URL] } },
    blockExplorers: { default: { name: 'Elysium Explorer', url: APP_EXPLORER_URL } },
    contracts: { multicall3: { address: MULTICALL3 } },
  });

/** The real Elysium chain (99901). */
export const elysium = chainFor(APP_CHAIN_ID);

/** Canonical on-chain addresses on Elysium (99901). Existence verified via eth_getCode 2026-12-01. */
export const KNOWN = {
  USDC: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65',
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  WHYPE: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81',
} as const;

/**
 * TEMPORARY: Robinhood Chain constants still used by the stocks module, the ETH price reader and the dev seed.
 * They are not on the app chain. Moving them to `src/shared/stocksChain.ts` (with a client for that chain)
 * removes this export.
 */
export const STOCKS_CHAIN_TEMP = {
  CHAIN_ID: 4663,
  NAME: 'Robinhood Chain',
  RPC_URL: 'https://rpc.mainnet.chain.robinhood.com',
  EXPLORER_URL: 'https://explorer.mainnet.chain.robinhood.com',
  /** USDG, the stock pools' quote token (6 decimals). */
  QUOTE_TOKEN: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  UNISWAP_V3_FACTORY: '0x1f7d7550B1b028f7571E69A784071F0205FD2EfA',
  WETH: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  QUOTE_WETH_POOL_500: '0x69bfaf19c9f377bb306a89aed9f6b07e2c1a8d9a',
  QUOTE_WETH_POOL_3000: '0xa9188730fe85be88ad499d7d52b099e800fb0334',
  NVDA: '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC',
} as const;
