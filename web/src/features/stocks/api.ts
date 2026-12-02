import * as api from '@spindle/shared/api';
import { QUOTE_TOKEN, stocksChain } from '@spindle/shared/stocksChain';
import { useMutation, useQuery } from '@tanstack/react-query';
import { erc20Abi } from 'viem';
import { useBalance, useReadContracts } from 'wagmi';
import type { z } from 'zod';
import { apiFetch } from '../../api/client';
import { useMe } from '../../api/hooks';

export type StockBuy = z.infer<typeof api.PostStockBuyRes>;
export type StockSell = z.infer<typeof api.PostStockSellRes>;
export type StockReturn = z.infer<typeof api.PostStockReturnRes>;
export type StockStep = z.infer<typeof api.StockStep>;
export type StockRequest = z.infer<typeof api.GetStockRequestRes>;

/** The server's stocks switch (STOCKS_ENABLED). Unknown or off hides every stock surface. */
export function useStocksEnabled(): boolean {
  const me = useMe();
  return me.data?.features?.stocks === true;
}

export const sk = {
  buy: (token: string, micros: string) => ['app', 'stocks-buy', token, micros] as const,
  sell: (token: string, amount: string) => ['app', 'stocks-sell', token, amount] as const,
  request: (id: string) => ['app', 'stocks-request', id] as const,
};

export function useBuyQuote(token: string | undefined, micros: bigint | null) {
  const key = micros === null ? '' : micros.toString();
  return useQuery({
    queryKey: sk.buy(token ?? '', key),
    enabled: !!token && micros !== null && micros > 0n,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: () =>
      apiFetch('/v1/app/stocks/buy', {
        schema: api.PostStockBuyRes,
        method: 'POST',
        body: { token, amountMicros: key },
      }),
  });
}

export function useSellQuote(token: string | undefined, amount: bigint | null) {
  const key = amount === null ? '' : amount.toString();
  return useQuery({
    queryKey: sk.sell(token ?? '', key),
    enabled: !!token && amount !== null && amount > 0n,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: () =>
      apiFetch('/v1/app/stocks/sell', {
        schema: api.PostStockSellRes,
        method: 'POST',
        body: { token, amount: key },
      }),
  });
}

/** Quote for sending pool tokens back to the app chain as USDC (the whole balance unless `amountMicros`). */
export function useReturnQuote() {
  return useMutation({
    mutationFn: (amountMicros?: string) =>
      apiFetch('/v1/app/stocks/return', {
        schema: api.PostStockReturnRes,
        method: 'POST',
        body: amountMicros ? { amountMicros } : {},
      }),
  });
}

/** Polls a Relay request every 3 s until it is final (only while a trade is in flight). */
export function useStockRequest(requestId: string | null, tx: string | null) {
  return useQuery({
    queryKey: sk.request(requestId ?? ''),
    enabled: !!requestId && !!tx,
    retry: 2,
    refetchInterval: (q) => (q.state.data?.final ? false : 3000),
    queryFn: () =>
      apiFetch(`/v1/app/stocks/requests/${requestId}?tx=${tx}`, { schema: api.GetStockRequestRes }),
  });
}

/**
 * Holdings at the user's address on the stocks chain: each token, the pool token and gas, in one multicall.
 * Refetched after a trade, never polled.
 */
export function useStockHoldings(address: `0x${string}` | undefined, tokens: readonly string[]) {
  const reads = useReadContracts({
    contracts: [...tokens, QUOTE_TOKEN.address].map((t) => ({
      address: t as `0x${string}`,
      abi: erc20Abi,
      functionName: 'balanceOf' as const,
      args: [address as `0x${string}`] as const,
      chainId: stocksChain.id,
    })),
    query: { enabled: !!address && tokens.length > 0 },
  });
  const native = useBalance({ address, chainId: stocksChain.id, query: { enabled: !!address } });
  const byToken = new Map<string, bigint>();
  tokens.forEach((t, i) => {
    const r = reads.data?.[i];
    if (r?.status === 'success') byToken.set(t.toLowerCase(), r.result as bigint);
  });
  const q = reads.data?.[tokens.length];
  return {
    byToken,
    quote: q?.status === 'success' ? (q.result as bigint) : undefined,
    native: native.data?.value,
    loading: reads.isPending,
    refetch: () => {
      void reads.refetch();
      void native.refetch();
    },
  };
}
