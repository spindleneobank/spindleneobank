import { STOCKS_CHAIN_ID } from '@spindle/shared/stocksChain';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { env } from '../../../config';
import { ApiError } from '../../errors';
import type { MockFixtures } from '../mock';
import { readMockSession } from './auth';

const STOCKS = [
  {
    address: '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec',
    symbol: 'NVDA',
    name: 'NVIDIA Stock Token',
    decimals: 18,
    poolFee: 500,
    px: 138,
  },
  {
    address: '0x322f0929c4625ed5bad873c95208d54e1c003b2d',
    symbol: 'TSLA',
    name: 'Tesla Stock Token',
    decimals: 18,
    poolFee: 500,
    px: 251,
  },
  {
    address: '0xaf3d76f1834a1d425780943c99ea8a608f8a93f9',
    symbol: 'AAPL',
    name: 'Apple Stock Token',
    decimals: 18,
    poolFee: 3000,
    px: 229,
  },
] as const;
const ROUTER = '0x00000000000000000000000000000000000b0001';
const scenario = () => new URLSearchParams(window.location.search).get('scenario');
const stocksOff = () => new URLSearchParams(window.location.search).get('stocks') === 'off';
/** Mock stand-ins on the stocks chain: its pool token, Uniswap router and Relay's depository. */
const STOCKS_CHAIN = STOCKS_CHAIN_ID;
const POOL_TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const STOCKS_ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const depositAbi = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);
const hex32 = () =>
  `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
const polls = new Map<string, number>();

function relaySteps(chainId: number, token: string, amount: bigint, user: string, id: `0x${string}`) {
  return [
    {
      id: 'approve',
      kind: 'transaction' as const,
      items: [
        {
          to: token.toLowerCase(),
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, amount] }),
          value: '0',
          chainId,
        },
      ],
    },
    {
      id: 'deposit',
      kind: 'transaction' as const,
      items: [
        {
          to: DEPOSITORY,
          data: encodeFunctionData({
            abi: depositAbi,
            functionName: 'depositErc20',
            args: [user as `0x${string}`, token as `0x${string}`, amount, id],
          }),
          value: '0',
          chainId,
        },
      ],
    },
  ];
}
const off = () => new ApiError('STOCKS_DISABLED', 'Stock Tokens are turned off right now.', 409);

export const stockFixtures: MockFixtures = {
  'GET /v1/app/stocks': ({ mode }) => {
    if (!readMockSession()) throw new ApiError('UNAUTHENTICATED', 'Not signed in', 401);
    if (mode === 'empty' || stocksOff()) return [];
    return STOCKS.map(({ px: _px, ...s }) => s);
  },
  'POST /v1/app/stocks/quote': ({ body }) => {
    if (!readMockSession()) throw new ApiError('UNAUTHENTICATED', 'Not signed in', 401);
    const b = body as { token: string; amountInMicros: string; slippageBps?: number };
    const st = STOCKS.find((s) => s.address === b.token);
    if (!st) throw new ApiError('VALIDATION', 'Unknown token', 400);
    if (scenario() === 'noliq') {
      throw new ApiError('INSUFFICIENT_LIQUIDITY', 'quote unavailable: not enough pool liquidity', 422);
    }
    const amountIn = BigInt(b.amountInMicros);
    const out = (amountIn * 10n ** BigInt(st.decimals - 6)) / BigInt(st.px);
    const impact = scenario() === 'impact' || amountIn > 5_000_000_000n ? 340 : 12;
    const slip = BigInt(b.slippageBps ?? 50);
    const minOut = (out * (10_000n - slip)) / 10_000n;
    const now = Date.now();
    return {
      amountOut: out.toString(),
      priceImpactBps: impact,
      feeBps: st.poolFee / 100,
      minOut: minOut.toString(),
      warnImpact: impact > 200,
      approve: { to: env.addresses.usdc, functionName: 'approve', args: [ROUTER, amountIn.toString()] },
      swap: {
        to: ROUTER,
        functionName: 'exactInputSingle',
        args: [
          {
            tokenIn: env.addresses.usdc,
            tokenOut: st.address,
            fee: st.poolFee,
            recipient: readMockSession()?.address,
            amountIn: amountIn.toString(),
            amountOutMinimum: minOut.toString(),
            sqrtPriceLimitX96: '0',
          },
        ],
        value: '0',
      },
      quotedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    };
  },
  'POST /v1/app/stocks/buy': ({ body }) => {
    const session = readMockSession();
    if (!session) throw new ApiError('UNAUTHENTICATED', 'Not signed in', 401);
    if (stocksOff()) throw off();
    const b = body as { token: string; amountMicros: string; slippageBps?: number };
    const st = STOCKS.find((s) => s.address === b.token);
    if (!st) throw new ApiError('VALIDATION', 'unknown or disabled stock token', 400);
    if (scenario() === 'noliq') {
      throw new ApiError('INSUFFICIENT_LIQUIDITY', 'quote unavailable: not enough pool liquidity', 409);
    }
    const amount = BigInt(b.amountMicros);
    const out = (amount * 10n ** BigInt(st.decimals - 6)) / BigInt(st.px);
    const minOut = (out * (10_000n - BigInt(b.slippageBps ?? 50))) / 10_000n;
    const impact = scenario() === 'impact' || amount > 5_000_000_000n ? 340 : 4;
    const topup = scenario() !== 'hasgas';
    const pay = amount + 59_000n + (topup ? 2_000_100n : 0n);
    const requestId = hex32();
    const now = Date.now();
    return {
      requestId,
      steps: relaySteps(env.chainId, env.addresses.usdc, pay, session.address, requestId),
      payMicros: pay.toString(),
      swapMicros: amount.toString(),
      amountOut: out.toString(),
      minOut: minOut.toString(),
      priceImpactBps: impact,
      warnImpact: impact > 200,
      feeBps: st.poolFee / 100,
      relayFeeUsd: '0.059000',
      gasTopup: topup ? { nativeWei: '1170426697545331', usd: '2.000100' } : null,
      timeEstimateSec: 1,
      stocksChainId: STOCKS_CHAIN,
      quotedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    };
  },
  'POST /v1/app/stocks/sell': ({ body }) => {
    const session = readMockSession();
    if (!session) throw new ApiError('UNAUTHENTICATED', 'Not signed in', 401);
    if (stocksOff()) throw off();
    const b = body as { token: string; amount: string };
    const st = STOCKS.find((s) => s.address === b.token);
    if (!st) throw new ApiError('VALIDATION', 'unknown or disabled stock token', 400);
    const amount = BigInt(b.amount);
    const out = (amount * BigInt(st.px)) / 10n ** BigInt(st.decimals - 6);
    const now = Date.now();
    return {
      chainId: STOCKS_CHAIN,
      steps: [
        {
          id: 'approve',
          kind: 'transaction',
          items: [
            {
              to: st.address,
              data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [STOCKS_ROUTER, amount] }),
              value: '0',
              chainId: STOCKS_CHAIN,
            },
          ],
        },
        {
          id: 'swap',
          kind: 'transaction',
          items: [{ to: STOCKS_ROUTER, data: '0x5ae401dc', value: '0', chainId: STOCKS_CHAIN }],
        },
      ],
      amountOutMicros: out.toString(),
      minOutMicros: ((out * 9_950n) / 10_000n).toString(),
      priceImpactBps: 4,
      warnImpact: false,
      feeBps: st.poolFee / 100,
      nativeBalanceWei: scenario() === 'nogas' ? '0' : '1170426697545331',
      needsGas: scenario() === 'nogas',
      quotedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    };
  },
  'POST /v1/app/stocks/return': ({ body }) => {
    const session = readMockSession();
    if (!session) throw new ApiError('UNAUTHENTICATED', 'Not signed in', 401);
    if (stocksOff()) throw off();
    const amount = BigInt((body as { amountMicros?: string }).amountMicros ?? '5000000');
    const requestId = hex32();
    return {
      requestId,
      chainId: STOCKS_CHAIN,
      steps: relaySteps(STOCKS_CHAIN, POOL_TOKEN, amount, session.address, requestId),
      sendMicros: amount.toString(),
      receiveMicros: (amount - 25_000n).toString(),
      minReceiveMicros: (((amount - 25_000n) * 98n) / 100n).toString(),
      relayFeeUsd: '0.025000',
      timeEstimateSec: 1,
      nativeBalanceWei: '1170426697545331',
      needsGas: false,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
  },
  'GET /v1/app/stocks/requests/:requestId': ({ params, query }) => {
    if (!readMockSession()) throw new ApiError('UNAUTHENTICATED', 'Not signed in', 401);
    if (stocksOff()) throw off();
    const n = (polls.get(params.requestId ?? '') ?? 0) + 1;
    polls.set(params.requestId ?? '', n);
    const tx = query.get('tx') ?? '';
    if (n < 2) return { state: 'pending', final: false, inTxHashes: [tx], txHashes: [] };
    if (scenario() === 'refund') return { state: 'refund', final: true, inTxHashes: [tx], txHashes: [] };
    return { state: 'success', final: true, inTxHashes: [tx], txHashes: [hex32()] };
  },
};
