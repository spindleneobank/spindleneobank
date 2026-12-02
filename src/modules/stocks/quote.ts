import { STOCKS_MULTICALL3 } from '@spindle/shared/stocksChain';
import { type Address, BaseError, ContractFunctionRevertedError, encodeFunctionData, parseAbi } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { erc20Abi, quoterV2Abi, stockAddresses, swapRouter02Abi, uniswapV3PoolAbi } from './abi';
import { stocksRead } from './chain';

export const Q96 = 2n ** 96n;
export const WARN_IMPACT_BPS = 200;
export const QUOTE_TTL_MS = 60_000;
export const TWAP_WINDOW_SEC = 1800;
/** How long a signed swap stays valid on-chain. */
export const SWAP_DEADLINE_SEC = 300;
/** Mutable so tests can lower it. */
export const quoteSettings = { maxTwapDeviationBps: config.STOCK_MAX_TWAP_DEVIATION_BPS };

/** Average tick from two `tickCumulative` readings, rounded towards negative infinity like Uniswap's oracle. */
export function twapTickOf(cumulatives: readonly [bigint, bigint], windowSec = TWAP_WINDOW_SEC): number {
  const delta = cumulatives[1] - cumulatives[0];
  const w = BigInt(windowSec);
  const q = delta / w;
  return Number(delta < 0n && delta % w !== 0n ? q - 1n : q);
}

/** How far the spot tick is from the TWAP tick, in bps of price (each tick is a factor of 1.0001). */
export function tickDeviationBps(spotTick: number, twapTick: number): number {
  return Math.round((1.0001 ** Math.abs(spotTick - twapTick) - 1) * 10_000);
}

/**
 * Price impact in bps of `amountOut` against the pool mid price (from slot0.sqrtPriceX96),
 * with the LP fee excluded from the comparison (so it measures slippage from trade size only).
 * `inIsToken0` says whether the input token is the pool's token0. Returns >= 0 (rounding artefacts clamp to 0).
 */
export function priceImpactBps(args: {
  amountIn: bigint;
  amountOut: bigint;
  sqrtPriceX96: bigint;
  inIsToken0: boolean;
  fee: number;
}): number {
  const { amountIn, amountOut, sqrtPriceX96, inIsToken0, fee } = args;
  if (sqrtPriceX96 <= 0n || amountIn <= 0n) return 0;
  const inAfterFee = (amountIn * BigInt(1_000_000 - fee)) / 1_000_000n;
  const sq = sqrtPriceX96 * sqrtPriceX96;
  // price(token1 raw per token0 raw) = sq / 2^192
  const expected = inIsToken0 ? (inAfterFee * sq) >> 192n : (inAfterFee << 192n) / sq;
  if (expected <= 0n) return 0;
  const diff = expected - amountOut;
  if (diff <= 0n) return 0;
  return Number((diff * 10_000n) / expected);
}

/** True for an EVM execution revert (viem ContractFunctionRevertedError or a node "execution reverted"). */
export function isRevert(err: unknown): boolean {
  if (err instanceof BaseError) {
    if (err.walk((e) => e instanceof ContractFunctionRevertedError)) return true;
  }
  const msg = err instanceof Error ? err.message : '';
  return /execution reverted/i.test(msg);
}

export const minOutFor = (amountOut: bigint, slippageBps: number) =>
  (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;

export type StockRow = {
  address: string;
  symbol: string;
  name: string | null;
  decimals: number;
  poolFee: number | null;
  poolAddress: string | null;
  enabled: boolean;
};

export type QuoteDeps = {
  /** Resolve a curated row by lowercase address; undefined when absent. */
  getStock: (address: string) => Promise<StockRow | undefined>;
  quoteExactIn: (p: {
    tokenIn: Address;
    tokenOut: Address;
    amountIn: bigint;
    fee: number;
  }) => Promise<bigint>;
  readPool: (pool: Address) => Promise<{ sqrtPriceX96: bigint; tick: number; token0: Address }>;
  /** Average tick over the last `TWAP_WINDOW_SEC`. Rejects if the pool's oracle does not reach back that far. */
  twapTick: (pool: Address) => Promise<number>;
  /** ERC-20 allowance of `owner` to `spender`; the quote token unless `token` is given. */
  allowance: (owner: Address, spender: Address, token?: Address) => Promise<bigint>;
  /** Native balance and (when `token` is given) token balance of `owner`, in one batched read. */
  balances: (owner: Address, token?: Address) => Promise<{ native: bigint; token: bigint }>;
  now: () => number;
};

const multicall3Abi = parseAbi(['function getEthBalance(address addr) view returns (uint256 balance)']);

/** Reads on the stocks chain. The client batches same-tick reads into one Multicall3 call. */
export const chainQuoteDeps = (getStock: QuoteDeps['getStock']): QuoteDeps => ({
  getStock,
  now: () => Date.now(),
  async quoteExactIn({ tokenIn, tokenOut, amountIn, fee }) {
    const { result } = await stocksRead.client.simulateContract({
      address: stockAddresses().quoter,
      abi: quoterV2Abi,
      functionName: 'quoteExactInputSingle',
      args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
    });
    return result[0];
  },
  async readPool(pool) {
    const [slot0, token0] = await Promise.all([
      stocksRead.client.readContract({ address: pool, abi: uniswapV3PoolAbi, functionName: 'slot0' }),
      stocksRead.client.readContract({ address: pool, abi: uniswapV3PoolAbi, functionName: 'token0' }),
    ]);
    return { sqrtPriceX96: slot0[0], tick: slot0[1], token0: token0.toLowerCase() as Address };
  },
  async twapTick(pool) {
    const [cumulatives] = await stocksRead.client.readContract({
      address: pool,
      abi: uniswapV3PoolAbi,
      functionName: 'observe',
      args: [[TWAP_WINDOW_SEC, 0]],
    });
    return twapTickOf(cumulatives as unknown as [bigint, bigint]);
  },
  allowance: (owner, spender, token) =>
    stocksRead.client.readContract({
      address: token ?? stockAddresses().quoteToken,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [owner, spender],
    }),
  async balances(owner, token) {
    const [native, held] = await Promise.all([
      stocksRead.client.readContract({
        address: STOCKS_MULTICALL3,
        abi: multicall3Abi,
        functionName: 'getEthBalance',
        args: [owner],
      }),
      token
        ? stocksRead.client.readContract({
            address: token,
            abi: erc20Abi,
            functionName: 'balanceOf',
            args: [owner],
          })
        : Promise.resolve(0n),
    ]);
    return { native, token: held };
  },
});

const upstream =
  (what: string) =>
  (err: unknown): never => {
    if (err instanceof AppError) throw err;
    throw new AppError('UPSTREAM_UNAVAILABLE', `${what} unavailable, try again shortly`);
  };

export function checkSlippage(slippageBps: number): void {
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 1000) {
    throw new AppError('VALIDATION', 'slippageBps must be 1..1000');
  }
}

export function positiveAmount(value: string, name: string): bigint {
  if (!/^\d+$/.test(value) || BigInt(value) <= 0n) {
    throw new AppError('VALIDATION', `${name} must be a positive integer`);
  }
  return BigInt(value);
}

/** The curated, enabled row for `token` with its pinned pool, or a 400. */
export async function curatedStock(deps: Pick<QuoteDeps, 'getStock'>, token: string) {
  const row = await deps.getStock(token.toLowerCase());
  if (!row?.enabled || row.poolFee == null || !row.poolAddress) {
    throw new AppError('VALIDATION', 'unknown or disabled stock token');
  }
  return { row, token: row.address as Address, pool: row.poolAddress as Address, fee: row.poolFee };
}

/**
 * Prices `amountIn` of `tokenIn` into `tokenOut` on the pinned pool: QuoterV2 output, the TWAP guard, price impact
 * and the slippage floor. Shared by every buy and sell quote.
 */
export async function priceSwap(
  deps: QuoteDeps,
  p: {
    tokenIn: Address;
    tokenOut: Address;
    pool: Address;
    fee: number;
    amountIn: bigint;
    slippageBps: number;
  },
) {
  const [amountOut, poolState, twapTick] = await Promise.all([
    deps
      .quoteExactIn({ tokenIn: p.tokenIn, tokenOut: p.tokenOut, amountIn: p.amountIn, fee: p.fee })
      .catch((err: unknown) => {
        // Only a quoter revert means the pool cannot fill this size; anything else is an RPC problem.
        if (isRevert(err)) {
          throw new AppError(
            'INSUFFICIENT_LIQUIDITY',
            'quote unavailable: not enough pool liquidity for this amount',
          );
        }
        return upstream('quote')(err);
      }),
    deps.readPool(p.pool).catch(upstream('pool state')),
    deps.twapTick(p.pool).catch(upstream('price oracle')),
  ]);
  if (amountOut <= 0n) throw new AppError('INSUFFICIENT_LIQUIDITY', 'quote returned zero output');
  const deviationBps = tickDeviationBps(poolState.tick, twapTick);
  if (deviationBps > quoteSettings.maxTwapDeviationBps) {
    throw new AppError(
      'INSUFFICIENT_LIQUIDITY',
      'quote unavailable: the pool price moved too far from its 30-minute average, try again shortly',
      undefined,
      { deviationBps },
    );
  }
  const impact = priceImpactBps({
    amountIn: p.amountIn,
    amountOut,
    sqrtPriceX96: poolState.sqrtPriceX96,
    inIsToken0: poolState.token0 === p.tokenIn,
    fee: p.fee,
  });
  return {
    amountOut,
    minOut: minOutFor(amountOut, p.slippageBps),
    priceImpactBps: impact,
    warnImpact: impact > WARN_IMPACT_BPS,
    /** Pool LP fee in bps (fee tier / 100); excluded from priceImpactBps. */
    feeBps: p.fee / 100,
  };
}

export { upstream as upstreamError };

/**
 * Quote quote-token -> stock for a swap signed directly on the stocks chain. Only curated, enabled tokens;
 * recipient is always `user`. `amountInMicros` is quote-token micros (6 decimals).
 */
export async function quote(
  deps: QuoteDeps,
  input: { token: string; amountInMicros: string; slippageBps?: number; user: string },
) {
  const slippageBps = input.slippageBps ?? 50;
  checkSlippage(slippageBps);
  const amountIn = positiveAmount(input.amountInMicros, 'amountInMicros');
  const { token: tokenOut, pool, fee } = await curatedStock(deps, input.token);
  const a = stockAddresses();
  const user = input.user.toLowerCase() as Address;

  const [priced, allowance] = await Promise.all([
    priceSwap(deps, { tokenIn: a.quoteToken, tokenOut, pool, fee, amountIn, slippageBps }),
    deps.allowance(user, a.router).catch(upstream('allowance read')),
  ]);
  const { amountOut, minOut } = priced;
  const quotedMs = deps.now();

  return {
    amountOut: amountOut.toString(),
    priceImpactBps: priced.priceImpactBps,
    minOut: minOut.toString(),
    warnImpact: priced.warnImpact,
    feeBps: priced.feeBps,
    ...(allowance < amountIn
      ? {
          approve: {
            to: a.quoteToken,
            functionName: 'approve',
            args: [a.router, amountIn.toString()],
          },
        }
      : {}),
    swap: {
      to: a.router,
      // `exactInputSingle` has no deadline of its own on SwapRouter02; this multicall overload carries one
      functionName: 'multicall',
      args: [
        String(Math.floor(quotedMs / 1000) + SWAP_DEADLINE_SEC),
        [
          encodeFunctionData({
            abi: swapRouter02Abi,
            functionName: 'exactInputSingle',
            args: [
              {
                tokenIn: a.quoteToken,
                tokenOut,
                fee,
                recipient: user,
                amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0n,
              },
            ],
          }),
        ],
      ],
      value: '0' as const,
    },
    quotedAt: new Date(quotedMs).toISOString(),
    expiresAt: new Date(quotedMs + QUOTE_TTL_MS).toISOString(),
  };
}
