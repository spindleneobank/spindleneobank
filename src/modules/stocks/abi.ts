import { QUOTE_TOKEN, STOCKS_UNISWAP } from '@spindle/shared/stocksChain';
import { parseAbi } from 'viem';
import { config } from '../../config';

export { erc20Abi, quoterV2Abi, swapRouter02Abi, uniswapV3PoolAbi } from '@spindle/shared/abi';

export const factoryAbi = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
  'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
]);

/** Router/quoter expose `factory()`; used to verify the pinned periphery addresses on-chain. */
export const peripheryAbi = parseAbi(['function factory() view returns (address)']);

export const FEE_TIERS = [100, 500, 3000, 10000] as const;

/** Uniswap v3 periphery on the stocks chain, verified on-chain in stocks.int.test.ts. Env vars override. */
export const PINNED = {
  QUOTER: STOCKS_UNISWAP.QUOTER_V2,
  ROUTER: STOCKS_UNISWAP.SWAP_ROUTER_02,
} as const;

const lower = (a: string) => a.toLowerCase() as `0x${string}`;

/** Addresses on the stocks chain. `quoteToken` is the token every curated pool is quoted in. */
export function stockAddresses() {
  return {
    quoteToken: lower(QUOTE_TOKEN.address),
    factory: lower(config.UNISWAP_V3_FACTORY ?? STOCKS_UNISWAP.FACTORY),
    quoter: lower(config.UNISWAP_V3_QUOTER ?? PINNED.QUOTER),
    router: lower(config.UNISWAP_V3_ROUTER ?? PINNED.ROUTER),
  };
}
