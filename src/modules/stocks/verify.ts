import type { Address } from 'viem';
import { BaseError } from 'viem';
import { erc20Abi, FEE_TIERS, factoryAbi, stockAddresses, uniswapV3PoolAbi } from './abi';
import { stocksRead } from './chain';

const ZERO = '0x0000000000000000000000000000000000000000';

/** Smallest quote-token balance a pinned pool must hold, in quote-token micros (`STOCK_MIN_POOL_QUOTE`, whole tokens). */
export const minPoolQuoteMicros = () => BigInt(process.env.STOCK_MIN_POOL_QUOTE ?? '50000') * 1_000_000n;

export type PoolInfo = { fee: number; pool: Address; quoteMicros: bigint; liquidity: bigint };

/**
 * Every quote-token/token pool across fee tiers, deepest first by in-range `liquidity()`. Raw quote-token balance is
 * not a measure of depth: out-of-range funds can be parked in a pool and taken out again.
 */
export async function poolsFor(token: Address): Promise<PoolInfo[]> {
  const a = stockAddresses();
  const found: (PoolInfo | undefined)[] = await Promise.all(
    FEE_TIERS.map(async (fee): Promise<PoolInfo | undefined> => {
      const pool = await stocksRead.client.readContract({
        address: a.factory,
        abi: factoryAbi,
        functionName: 'getPool',
        args: [a.quoteToken, token, fee],
      });
      if (pool === ZERO) return undefined;
      const [quoteMicros, liquidity] = await Promise.all([
        stocksRead.client.readContract({
          address: a.quoteToken,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [pool],
        }),
        stocksRead.client.readContract({ address: pool, abi: uniswapV3PoolAbi, functionName: 'liquidity' }),
      ]);
      return { fee, pool: pool.toLowerCase() as Address, quoteMicros, liquidity };
    }),
  );
  return found
    .filter((p): p is PoolInfo => p !== undefined)
    .sort((x, y) => (x.liquidity < y.liquidity ? 1 : x.liquidity > y.liquidity ? -1 : 0));
}

/** viem errors that mean the contract itself answered badly (no data, revert, undecodable), not that the read failed. */
const DEFINITIVE_READ_ERRORS = new Set([
  'ContractFunctionZeroDataError',
  'ContractFunctionRevertedError',
  'AbiDecodingZeroDataError',
  'AbiDecodingDataSizeTooSmallError',
  'AbiDecodingDataSizeInvalidError',
  'InvalidAbiDecodingTypeError',
  'BytesSizeMismatchError',
  'SliceOffsetOutOfBoundsError',
]);

/** True when a metadata read failed because the contract answered badly; false for RPC/transport failures. */
export function isDefinitiveReadFailure(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return err.walk((e) => e instanceof Error && DEFINITIVE_READ_ERRORS.has(e.name)) != null;
}

export async function readTokenMeta(token: Address) {
  const [symbol, name, decimals] = await Promise.all([
    stocksRead.client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
    stocksRead.client.readContract({ address: token, abi: erc20Abi, functionName: 'name' }),
    stocksRead.client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
  ]);
  return { symbol, name, decimals: Number(decimals) };
}

export type VerifyResult =
  | {
      ok: true;
      address: string;
      symbol: string;
      name: string;
      decimals: number;
      poolFee: number;
      poolAddress: string;
      quoteLiquidityMicros: string;
      /** The deepest pool, when it is not the chosen one. */
      deepest?: PoolInfo;
      chosenLiquidity: bigint;
    }
  | { ok: false; reason: string };

/**
 * Checks a token and picks its pool: the one on fee tier `opts.fee` if given (a pinned or admin-chosen pool),
 * otherwise the deepest.
 */
export async function verifyStockToken(address: string, opts: { fee?: number } = {}): Promise<VerifyResult> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return { ok: false, reason: 'invalid address' };
  const token = address.toLowerCase() as Address;
  const a = stockAddresses();
  if (token === a.quoteToken) return { ok: false, reason: 'token is the quote token' };
  try {
    const code = await stocksRead.client.getCode({ address: token });
    if (!code || code === '0x') return { ok: false, reason: 'no contract code at address' };
    // An RPC/transport error rethrows into the outer catch ("chain read failed", retried next run); only a
    // definitive answer from the contract (no data, revert, undecodable) counts as "not an ERC-20".
    const meta = await readTokenMeta(token).catch((err: unknown) => {
      if (isDefinitiveReadFailure(err)) return undefined;
      throw err;
    });
    if (!meta?.symbol || meta.decimals < 0 || meta.decimals > 36) {
      return { ok: false, reason: 'not an ERC-20 (symbol/name/decimals unreadable)' };
    }
    const pools = await poolsFor(token);
    const deepest = pools[0];
    if (!deepest) return { ok: false, reason: 'no quote-token pool for this token' };
    const chosen = opts.fee === undefined ? deepest : pools.find((p) => p.fee === opts.fee);
    if (!chosen) return { ok: false, reason: `no quote-token pool on fee tier ${opts.fee}` };
    if (chosen.quoteMicros < minPoolQuoteMicros()) {
      return { ok: false, reason: `pool quote-token liquidity ${chosen.quoteMicros} below minimum` };
    }
    return {
      ok: true,
      address: token,
      ...meta,
      poolFee: chosen.fee,
      poolAddress: chosen.pool,
      quoteLiquidityMicros: chosen.quoteMicros.toString(),
      chosenLiquidity: chosen.liquidity,
      ...(deepest.pool === chosen.pool ? {} : { deepest }),
    };
  } catch (err) {
    return { ok: false, reason: `chain read failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
