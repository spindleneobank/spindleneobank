import { randomBytes } from 'node:crypto';
import { erc20Abi } from '@spindle/shared/abi';
import { QUOTE_TOKEN, STOCKS_CHAIN_ID, STOCKS_RELAY_SLUG } from '@spindle/shared/stocksChain';
import { type Address, encodeFunctionData } from 'viem';
import { AppError } from '../../lib/errors';
import { assertRelayModeSafe, cardSettings } from '../cards/settings';
import type { DestinationCall, RelayQuote } from '../relay/client';
import * as relayClient from '../relay/client';
import { verifiedOrder } from '../relay/order-id';
import { feesUsdOf } from '../relay/orders';
import { type ServedStep, stubDepositSteps } from '../relay/stub';
import { stockAddresses, swapRouter02Abi } from './abi';
import { stocksSettings } from './chain';
import {
  checkSlippage,
  curatedStock,
  positiveAmount,
  priceSwap,
  QUOTE_TTL_MS,
  type QuoteDeps,
  SWAP_DEADLINE_SEC,
  upstreamError,
} from './quote';
import { assertStockOrderIsSafe } from './relaySafety';

/** Relay's name for the app chain in a quote's order data. */
export const APP_RELAY_SLUG = 'elysium';
/** Smallest trade we route through Relay, in 6-decimal units ($1). */
export const MIN_RELAY_MICROS = 1_000_000n;
/** Stub mode's stand-ins for Relay's fee and gas top-up (dev only, no Relay call). */
const STUB_FEE_MICROS = 130_000n;
const STUB_TOPUP = { micros: 2_050_000n, nativeWei: '1170000000000000', usd: '2.00' };

/** Test seam for the Relay calls. */
export const stockRelay = { quote: relayClient.quote, track: relayClient.trackRequest };

const isStub = () => cardSettings.relayMode === 'stub';
const lower = (a: string) => a.toLowerCase() as Address;
const randomRequestId = () => `0x${randomBytes(32).toString('hex')}` as `0x${string}`;

const appSide = () => ({
  chainId: cardSettings.originChainId,
  slug: APP_RELAY_SLUG,
  token: lower(cardSettings.usdcAddress),
});
const stocksSide = () => ({
  chainId: STOCKS_CHAIN_ID,
  slug: STOCKS_RELAY_SLUG,
  token: lower(QUOTE_TOKEN.address),
});

const micros = (m: bigint) => `${m / 1_000_000n}.${(m % 1_000_000n).toString().padStart(6, '0')}`;
const usdToMicros = (v: string | undefined) =>
  v && /^\d+(\.\d+)?$/.test(v)
    ? BigInt(v.split('.')[0] as string) * 1_000_000n +
      BigInt((v.split('.')[1] ?? '').slice(0, 6).padEnd(6, '0'))
    : 0n;

function served(quote: RelayQuote): ServedStep[] {
  return quote.steps.map((s) => ({
    id: s.id,
    kind: 'transaction' as const,
    items: s.items.map((i) => ({
      to: i.data.to.toLowerCase(),
      data: i.data.data,
      value: i.data.value,
      chainId: i.data.chainId,
    })),
  }));
}

const timeEstimate = (q: RelayQuote) => Math.max(1, Math.round(q.details.timeEstimate ?? 60));

/** The two calls Relay runs on the stocks chain with the delivered pool tokens: approve the router, then buy for `user`. */
export function buyCalls(p: {
  token: Address;
  fee: number;
  user: Address;
  amount: bigint;
  minOut: bigint;
}): DestinationCall[] {
  const a = stockAddresses();
  return [
    {
      to: a.quoteToken,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [a.router, p.amount] }),
      value: '0',
    },
    {
      to: a.router,
      data: encodeFunctionData({
        abi: swapRouter02Abi,
        functionName: 'exactInputSingle',
        args: [
          {
            tokenIn: a.quoteToken,
            tokenOut: p.token,
            fee: p.fee,
            recipient: p.user,
            amountIn: p.amount,
            amountOutMinimum: p.minOut,
            sqrtPriceLimitX96: 0n,
          },
        ],
      }),
      value: '0',
    },
  ];
}

/**
 * Buy: one Relay request from the app chain. The user pays USDC there (approve if needed, then the deposit); Relay
 * delivers `amountMicros` of the pool token on the stocks chain and runs `buyCalls`, so the stock lands at the user's
 * address there. If the swap cannot meet `minOut`, the calls revert and Relay refunds the request.
 */
export async function buy(
  deps: QuoteDeps,
  input: { token: string; amountMicros: string; slippageBps?: number; user: string },
) {
  assertRelayModeSafe();
  const slippageBps = input.slippageBps ?? 50;
  checkSlippage(slippageBps);
  const amount = positiveAmount(input.amountMicros, 'amountMicros');
  if (amount < MIN_RELAY_MICROS) throw new AppError('VALIDATION', 'The smallest buy is 1 USDC.');
  const { token, pool, fee } = await curatedStock(deps, input.token);
  const a = stockAddresses();
  const user = lower(input.user);

  const [priced, held] = await Promise.all([
    priceSwap(deps, { tokenIn: a.quoteToken, tokenOut: token, pool, fee, amountIn: amount, slippageBps }),
    deps.balances(user).catch(upstreamError('balance read')),
  ]);
  const topupGas = held.native < stocksSettings.topupBelowWei;
  const calls = buyCalls({ token, fee, user, amount, minOut: priced.minOut });
  const quotedMs = deps.now();
  const common = {
    swapMicros: amount.toString(),
    amountOut: priced.amountOut.toString(),
    minOut: priced.minOut.toString(),
    priceImpactBps: priced.priceImpactBps,
    warnImpact: priced.warnImpact,
    feeBps: priced.feeBps,
    stocksChainId: STOCKS_CHAIN_ID,
    quotedAt: new Date(quotedMs).toISOString(),
    expiresAt: new Date(quotedMs + QUOTE_TTL_MS).toISOString(),
  };

  if (isStub()) {
    const requestId = randomRequestId();
    const pay = amount + STUB_FEE_MICROS + (topupGas ? STUB_TOPUP.micros : 0n);
    return {
      ...common,
      requestId,
      steps: stubDepositSteps(requestId, lower(cardSettings.usdcAddress), pay, cardSettings.appChainId),
      payMicros: pay.toString(),
      relayFeeUsd: micros(STUB_FEE_MICROS),
      gasTopup: topupGas ? { nativeWei: STUB_TOPUP.nativeWei, usd: STUB_TOPUP.usd } : null,
      timeEstimateSec: 1,
    };
  }

  const { quote } = await stockRelay.quote({
    user,
    recipient: user,
    originChainId: appSide().chainId,
    originCurrency: appSide().token,
    destinationChainId: STOCKS_CHAIN_ID,
    destinationCurrency: a.quoteToken,
    amount: amount.toString(),
    tradeType: 'EXACT_OUTPUT',
    txs: calls,
    topupGas,
    refundTo: user,
    includeProtocolData: true,
  });
  assertStockOrderIsSafe(quote, {
    kind: 'buy',
    user,
    origin: appSide(),
    destination: stocksSide(),
    amount,
    calls,
    topupGas,
    allowedTargets: cardSettings.relayAllowedTargets,
    solvers: cardSettings.relaySolvers,
    solverChains: cardSettings.relaySolverChains,
  });
  const topup = (quote.details as { currencyGasTopup?: { amount?: string; amountUsd?: string } })
    .currencyGasTopup;
  const topupUsd = usdToMicros(topup?.amountUsd);
  const fees = usdToMicros(feesUsdOf(quote));
  return {
    ...common,
    requestId: quote.requestId,
    steps: served(quote),
    payMicros: quote.details.currencyIn.amount,
    relayFeeUsd: micros(fees > topupUsd ? fees - topupUsd : 0n),
    gasTopup:
      topup?.amount && BigInt(topup.amount) > 0n ? { nativeWei: topup.amount, usd: micros(topupUsd) } : null,
    timeEstimateSec: timeEstimate(quote),
  };
}

/**
 * Sell, step 1: on the stocks chain the user approves the router (only when the allowance is short) and swaps the
 * token into the pool token, received at their own address. Relay cannot take the stock token itself.
 */
export async function sell(
  deps: QuoteDeps,
  input: { token: string; amount: string; slippageBps?: number; user: string },
) {
  const slippageBps = input.slippageBps ?? 50;
  checkSlippage(slippageBps);
  const amount = positiveAmount(input.amount, 'amount');
  const { row, token, pool, fee } = await curatedStock(deps, input.token);
  const a = stockAddresses();
  const user = lower(input.user);
  const [priced, held, allowance] = await Promise.all([
    priceSwap(deps, { tokenIn: token, tokenOut: a.quoteToken, pool, fee, amountIn: amount, slippageBps }),
    deps.balances(user, token).catch(upstreamError('balance read')),
    deps.allowance(user, a.router, token).catch(upstreamError('allowance read')),
  ]);
  if (held.token < amount) throw new AppError('VALIDATION', `You hold less ${row.symbol} than that.`);
  const quotedMs = deps.now();
  const steps: ServedStep[] = [];
  if (allowance < amount) {
    steps.push({
      id: 'approve',
      kind: 'transaction',
      items: [
        {
          to: token,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [a.router, amount] }),
          value: '0',
          chainId: STOCKS_CHAIN_ID,
        },
      ],
    });
  }
  steps.push({
    id: 'swap',
    kind: 'transaction',
    items: [
      {
        to: a.router,
        data: encodeFunctionData({
          abi: swapRouter02Abi,
          functionName: 'multicall',
          args: [
            BigInt(Math.floor(quotedMs / 1000) + SWAP_DEADLINE_SEC),
            [
              encodeFunctionData({
                abi: swapRouter02Abi,
                functionName: 'exactInputSingle',
                args: [
                  {
                    tokenIn: token,
                    tokenOut: a.quoteToken,
                    fee,
                    recipient: user,
                    amountIn: amount,
                    amountOutMinimum: priced.minOut,
                    sqrtPriceLimitX96: 0n,
                  },
                ],
              }),
            ],
          ],
        }),
        value: '0',
        chainId: STOCKS_CHAIN_ID,
      },
    ],
  });
  return {
    chainId: STOCKS_CHAIN_ID,
    steps,
    amountOutMicros: priced.amountOut.toString(),
    minOutMicros: priced.minOut.toString(),
    priceImpactBps: priced.priceImpactBps,
    warnImpact: priced.warnImpact,
    feeBps: priced.feeBps,
    nativeBalanceWei: held.native.toString(),
    needsGas: held.native < stocksSettings.sellMinNativeWei,
    quotedAt: new Date(quotedMs).toISOString(),
    expiresAt: new Date(quotedMs + QUOTE_TTL_MS).toISOString(),
  };
}

/**
 * Sell, step 2 (also returns pool tokens left from a refunded buy): one Relay request from the stocks chain that
 * sends the pool token back as USDC to the user's address on the app chain.
 */
export async function sendBack(deps: QuoteDeps, input: { user: string; amountMicros?: string }) {
  assertRelayModeSafe();
  const a = stockAddresses();
  const user = lower(input.user);
  const held = await deps.balances(user, a.quoteToken).catch(upstreamError('balance read'));
  const amount =
    input.amountMicros === undefined ? held.token : positiveAmount(input.amountMicros, 'amountMicros');
  if (amount > held.token) throw new AppError('VALIDATION', 'That is more than you hold.');
  if (amount < MIN_RELAY_MICROS) throw new AppError('VALIDATION', 'Nothing to send back: less than 1 USDC.');
  const quotedMs = deps.now();
  const gas = {
    nativeBalanceWei: held.native.toString(),
    needsGas: held.native < stocksSettings.sellMinNativeWei,
    expiresAt: new Date(quotedMs + QUOTE_TTL_MS).toISOString(),
  };

  if (isStub()) {
    const requestId = randomRequestId();
    const receive = amount - STUB_FEE_MICROS;
    return {
      ...gas,
      requestId,
      chainId: STOCKS_CHAIN_ID,
      steps: stubDepositSteps(requestId, a.quoteToken, amount, STOCKS_CHAIN_ID),
      sendMicros: amount.toString(),
      receiveMicros: receive.toString(),
      minReceiveMicros: ((receive * 98n) / 100n).toString(),
      relayFeeUsd: micros(STUB_FEE_MICROS),
      timeEstimateSec: 1,
    };
  }

  const { quote } = await stockRelay.quote({
    user,
    recipient: user,
    originChainId: STOCKS_CHAIN_ID,
    originCurrency: a.quoteToken,
    destinationChainId: appSide().chainId,
    destinationCurrency: appSide().token,
    amount: amount.toString(),
    tradeType: 'EXACT_INPUT',
    refundTo: user,
    includeProtocolData: true,
  });
  assertStockOrderIsSafe(quote, {
    kind: 'sell',
    user,
    origin: stocksSide(),
    destination: appSide(),
    amount,
    calls: [],
    topupGas: false,
    allowedTargets: cardSettings.relayAllowedTargets,
    solvers: cardSettings.relaySolvers,
    solverChains: cardSettings.relaySolverChains,
  });
  const pay = verifiedOrder(quote as { protocol?: unknown })?.orderData.output.payments[0];
  return {
    ...gas,
    requestId: quote.requestId,
    chainId: STOCKS_CHAIN_ID,
    steps: served(quote),
    sendMicros: amount.toString(),
    receiveMicros: quote.details.currencyOut.amount,
    minReceiveMicros: String(pay?.minimumAmount ?? quote.details.currencyOut.amount),
    relayFeeUsd: feesUsdOf(quote),
    timeEstimateSec: timeEstimate(quote),
  };
}

export type StubReceiptCheck = (requestId: string, tx: `0x${string}`, user: string) => Promise<boolean>;

/**
 * Where a buy or send-back request stands at Relay. Stub mode has no Relay request: a buy is done once its deposit
 * into the dev stub is mined (`stubDeposited`).
 */
export async function requestStatus(
  requestId: string,
  opts: { tx?: string; user: string; stubDeposited: StubReceiptCheck },
) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new AppError('VALIDATION', 'Invalid request id.');
  if (isStub()) {
    assertRelayModeSafe();
    const done =
      opts.tx && /^0x[0-9a-fA-F]{64}$/.test(opts.tx)
        ? await opts.stubDeposited(requestId, opts.tx as `0x${string}`, opts.user).catch(() => false)
        : false;
    return done
      ? { state: 'success' as const, final: true, inTxHashes: opts.tx ? [opts.tx] : [], txHashes: [] }
      : { state: 'waiting' as const, final: false, inTxHashes: [], txHashes: [] };
  }
  const r = await stockRelay.track(requestId);
  return {
    state: r.state,
    final: r.final,
    inTxHashes: r.inTxHashes,
    txHashes: r.txHashes,
    ...(r.originChainId !== undefined ? { originChainId: r.originChainId } : {}),
    ...(r.destinationChainId !== undefined ? { destinationChainId: r.destinationChainId } : {}),
  };
}
