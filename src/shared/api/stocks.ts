import { z } from 'zod';
import { MicrosString } from '../money';
import { Address, Bytes32, ContractCall, Hex, IsoTime } from './common';

export const StockToken = z.object({
  address: Address,
  symbol: z.string(),
  name: z.string(),
  decimals: z.number().int(),
  poolFee: z.number().int(),
});
export const GetStocksReq = z.void();
export const GetStocksRes = z.array(StockToken);

export const PostStocksQuoteReq = z.object({
  token: Address,
  amountInMicros: MicrosString,
  slippageBps: z.number().int().min(1).max(1000).default(50),
});
export const PostStocksQuoteRes = z.object({
  amountOut: z.string().regex(/^\d+$/).describe('token base units'),
  priceImpactBps: z.number().int(),
  feeBps: z.number().int().describe('pool fee tier in bps (excluded from priceImpactBps)'),
  minOut: z.string().regex(/^\d+$/),
  warnImpact: z.boolean(),
  approve: ContractCall.optional(),
  swap: ContractCall.extend({ functionName: z.string(), value: z.literal('0') }),
  quotedAt: IsoTime,
  expiresAt: IsoTime,
});

// ------------------------------------------------------------- buy and sell through Relay

const Raw = z.string().regex(/^\d+$/);
const UsdString = z.string().regex(/^\d+(\.\d+)?$/);

/** One wallet transaction, prebuilt: send it as is on `chainId`. */
export const StockTx = z.object({ to: Address, data: Hex, value: z.string(), chainId: z.number().int() });
export const StockStep = z.object({
  id: z.string(),
  kind: z.literal('transaction'),
  items: z.array(StockTx),
});

/** Buy a curated token with app-chain USDC: Relay swaps it into the pool token on the stocks chain and buys there. */
export const PostStockBuyReq = z.object({
  token: Address,
  /** Pool-token micros the stock is bought with (USDC-equivalent, 6 decimals); `payMicros` adds Relay's fee. */
  amountMicros: MicrosString,
  slippageBps: z.number().int().min(1).max(1000).default(50),
});
export const PostStockBuyRes = z.object({
  requestId: Bytes32,
  /** Signed on the app chain, in order: approve (only when the allowance is short), then the Relay deposit. */
  steps: z.array(StockStep),
  payMicros: MicrosString.describe('USDC the user pays on the app chain, fees included'),
  swapMicros: MicrosString.describe('pool-token micros the stock is bought with'),
  amountOut: Raw.describe('token base units, estimated'),
  minOut: Raw.describe('token base units, guaranteed or refunded'),
  priceImpactBps: z.number().int(),
  warnImpact: z.boolean(),
  feeBps: z.number().int().describe('pool fee tier in bps'),
  relayFeeUsd: UsdString,
  /** Gas for selling later, delivered with the stock when the user holds almost none on the stocks chain. */
  gasTopup: z.object({ nativeWei: Raw, usd: UsdString }).nullable(),
  timeEstimateSec: z.number().int(),
  stocksChainId: z.number().int(),
  quotedAt: IsoTime,
  expiresAt: IsoTime,
});

/** Sell step 1 (signed on the stocks chain): approve the token if needed, then swap it into the pool token. */
export const PostStockSellReq = z.object({
  token: Address,
  amount: Raw.describe('token base units'),
  slippageBps: z.number().int().min(1).max(1000).default(50),
});
export const PostStockSellRes = z.object({
  chainId: z.number().int(),
  steps: z.array(StockStep),
  amountOutMicros: MicrosString.describe('pool-token micros, estimated'),
  minOutMicros: MicrosString,
  priceImpactBps: z.number().int(),
  warnImpact: z.boolean(),
  feeBps: z.number().int(),
  nativeBalanceWei: Raw,
  /** The user holds too little of the stocks chain's gas token for the sell transactions. */
  needsGas: z.boolean(),
  quotedAt: IsoTime,
  expiresAt: IsoTime,
});

/** Sell step 2 (signed on the stocks chain): send the pool token back as USDC on the app chain through Relay. */
export const PostStockReturnReq = z.object({
  /** Default: the whole pool-token balance at the user's address on the stocks chain. */
  amountMicros: MicrosString.optional(),
});
export const PostStockReturnRes = z.object({
  requestId: Bytes32,
  chainId: z.number().int(),
  steps: z.array(StockStep),
  sendMicros: MicrosString,
  receiveMicros: MicrosString.describe('USDC on the app chain, estimated'),
  minReceiveMicros: MicrosString,
  relayFeeUsd: UsdString,
  timeEstimateSec: z.number().int(),
  nativeBalanceWei: Raw,
  needsGas: z.boolean(),
  expiresAt: IsoTime,
});

export const StockRequestState = z.enum([
  'waiting',
  'depositing',
  'pending',
  'submitted',
  'success',
  'failure',
  'refund',
  'unknown',
]);
export const GetStockRequestRes = z.object({
  state: StockRequestState,
  final: z.boolean(),
  inTxHashes: z.array(z.string()),
  txHashes: z.array(z.string()),
  originChainId: z.number().int().optional(),
  destinationChainId: z.number().int().optional(),
});
