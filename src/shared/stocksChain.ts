import { createPublicClient, defineChain, fallback, http, type PublicClient } from 'viem';

/**
 * Robinhood Chain: where the curated stock tokens and their Uniswap v3 pools live. The app itself runs on its own
 * chain (`./chain`); stocks are bought there through Relay and held here at the user's same address. This file is
 * the only place that names this chain: everything else imports from it.
 */
export const STOCKS_CHAIN_ID = 4663;
export const STOCKS_CHAIN_NAME = 'Robinhood Chain';
/** Relay's name for this chain in a quote's order data (`protocol.v2.orderData`). */
export const STOCKS_RELAY_SLUG = 'robinhood';
export const STOCKS_RPC_URL = 'https://rpc.mainnet.chain.robinhood.com';
export const STOCKS_EXPLORER_URL = 'https://robin.etherscan.io';
export const STOCKS_NATIVE_CURRENCY = { name: 'Ether', symbol: 'ETH', decimals: 18 } as const;
export const STOCKS_MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as const;

/** The stock pools' quote token (USDG, 6 decimals). Relay delivers it on this chain and takes it back. */
export const QUOTE_TOKEN = {
  address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  symbol: 'USDG',
  decimals: 6,
} as const;

/**
 * Official Uniswap v3 deployment on this chain (Uniswap/sdks `sdk-core` addresses). All three have code and the
 * quoter and router report `factory()` == FACTORY (checked 2026-12-01). SwapRouter02's `exactInputSingle` has no
 * deadline field; `multicall(deadline, data[])` adds one.
 */
export const STOCKS_UNISWAP = {
  FACTORY: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa',
  QUOTER_V2: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
  SWAP_ROUTER_02: '0xcaf681a66d020601342297493863e78c959e5cb2',
} as const;

export const stocksExplorerTx = (hash: string) => `${STOCKS_EXPLORER_URL}/tx/${hash}`;
export const stocksExplorerAddress = (address: string) => `${STOCKS_EXPLORER_URL}/address/${address}`;

/** Chain definition for wallets (the web adds it as a second network, used to sign stock sells). */
export const stocksChain = defineChain({
  id: STOCKS_CHAIN_ID,
  name: STOCKS_CHAIN_NAME,
  nativeCurrency: STOCKS_NATIVE_CURRENCY,
  rpcUrls: { default: { http: [STOCKS_RPC_URL] } },
  blockExplorers: { default: { name: 'Explorer', url: STOCKS_EXPLORER_URL } },
  contracts: { multicall3: { address: STOCKS_MULTICALL3 } },
});

/**
 * Read-only client for the stocks chain: the given RPC URLs in order, then the public RPC, so one flaky endpoint
 * does not fail a read. Each endpoint retries transport errors briefly. Multicall batching on.
 */
export function createStocksClient(urls: readonly string[] = []): PublicClient {
  const list = [...new Set([...urls, STOCKS_RPC_URL])];
  const endpoint = (u: string) => http(u, { retryCount: 2, retryDelay: 200, timeout: 10_000 });
  return createPublicClient({
    chain: stocksChain,
    transport: list.length === 1 ? endpoint(list[0] as string) : fallback(list.map(endpoint)),
    batch: { multicall: true },
  }) as PublicClient;
}
