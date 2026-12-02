import { QUOTE_TOKEN, STOCKS_CHAIN_NAME, stocksChain } from '@spindle/shared/stocksChain';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useAccount, useSwitchChain } from 'wagmi';
import { ApiError } from '../../api/errors';
import { CTA } from '../../components/CTA';
import { formatMicros } from '../../components/Money';
import { Skeleton } from '../../components/Skeleton';
import { useToast } from '../../components/Toast';
import { chain } from '../../config';
import { useUsdcBalance } from '../card-funding/api';
import { formatUnitsTrim, parseAmount } from '../card-funding/lib';
import { useDebounced } from '../payments/queries';
import { useNow } from '../shell/ui';
import { type StockReturn, useReturnQuote, useSellQuote, useStockHoldings } from './api';
import type { Stock } from './BuyForm';
import { NEEDS_GAS, SELL_HOW, STOCK_DISCLOSURE } from './copy';
import { RelayProgress } from './RelayProgress';
import { StepRunner } from './StepRunner';

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
/** Below this the pool-token balance is not worth sending back (Relay's minimum is about $1). */
const MIN_RETURN = 1_000_000n;

function SwitchTo({ to, label }: { to: { id: number; name: string }; label?: string }) {
  const { switchChainAsync, isPending } = useSwitchChain();
  const { toast } = useToast();
  return (
    <div className="sd-tx-row">
      <CTA
      icon=""
      disabled={isPending}
      onClick={() =>
        void switchChainAsync({ chainId: to.id }).catch(() =>
          toast(`Could not switch network. Switch to ${to.name} in your wallet.`, 'error'),
        )
      }
    >
      {label ?? `Switch to ${to.name}`}
      </CTA>
    </div>
  );
}

/** Step 2 of a sale (or pool tokens left from a refund): Relay sends them back as USDC on the app chain. */
function SendBack({ onFinished }: { onFinished: () => void }) {
  const ret = useReturnQuote();
  const { chainId } = useAccount();
  const [sent, setSent] = useState<{ q: StockReturn; tx: string } | null>(null);
  const [final, setFinal] = useState<string | null>(null);
  const qc = useQueryClient();
  const bal = useUsdcBalance();
  // biome-ignore lint/correctness/useExhaustiveDependencies: quote once when this step opens
  useEffect(() => {
    ret.mutate(undefined);
  }, []);
  const q = ret.data;
  const onStocks = chainId === stocksChain.id;

  if (sent) {
    return (
      <div className="sd-sell-sent">
        <RelayProgress
          requestId={sent.q.requestId}
          tx={sent.tx}
          originIsApp={false}
          doneText={`Done. USDC arrived in your wallet on ${chain.name}.`}
          onFinal={(r) => {
            setFinal(r.state);
            void bal.refetch();
            void qc.invalidateQueries({ queryKey: ['readContract'] });
          }}
        />
        {final ? (
          <div className="sd-tx-row">
            {onStocks ? <SwitchTo to={chain} label={`Switch back to ${chain.name}`} /> : null}
            <CTA variant="secondary" icon="" onClick={onFinished}>
              Done
            </CTA>
          </div>
        ) : null}
      </div>
    );
  }
  if (ret.isPending) return <Skeleton height={96} />;
  if (ret.isError) {
    return (
      <p className="sd-warn" role="alert">
        Could not get a quote to send USDC back. {ret.error instanceof Error ? ret.error.message : ''}{' '}
        <button type="button" className="sd-link" onClick={() => ret.mutate(undefined)}>
          Retry
        </button>
      </p>
    );
  }
  if (!q) return null;
  return (
    <div className="sd-quote">
      <h3 className="sd-sub-h">Send the proceeds back as USDC</h3>
      <dl className="sd-kv">
        <div>
          <dt>You send</dt>
          <dd>
            {formatMicros(BigInt(q.sendMicros))} {QUOTE_TOKEN.symbol}
          </dd>
        </div>
        <div>
          <dt>You receive (est.)</dt>
          <dd>{formatMicros(BigInt(q.receiveMicros))} USDC</dd>
        </div>
        <div>
          <dt>Minimum received</dt>
          <dd>{formatMicros(BigInt(q.minReceiveMicros))} USDC</dd>
        </div>
        <div>
          <dt>Relay fee</dt>
          <dd>about ${Number(q.relayFeeUsd).toFixed(2)}</dd>
        </div>
      </dl>
      {q.needsGas ? <p className="sd-warn">{NEEDS_GAS}</p> : null}
      {onStocks ? (
        <StepRunner
          key={q.requestId}
          steps={q.steps}
          labels={{ approve: `Approve ${QUOTE_TOKEN.symbol}`, deposit: `Send to ${chain.name}` }}
          onDone={(r) => setSent({ q, tx: r.transactionHash })}
        />
      ) : (
        <SwitchTo to={stocksChain} />
      )}
    </div>
  );
}

/** Sell a Stock Token: swap it on the stocks chain, then Relay sends the proceeds back as USDC. */
export function SellForm({ stocks }: { stocks: Stock[] }) {
  const now = useNow();
  const { address, chainId } = useAccount();
  const holdings = useStockHoldings(
    address,
    stocks.map((s) => s.address),
  );
  const [tokenAddr, setTokenAddr] = useState(stocks[0]?.address ?? '');
  const token = stocks.find((s) => s.address === tokenAddr);
  const [text, setText] = useState('');
  const [ack, setAck] = useState(false);
  const [phase, setPhase] = useState<'swap' | 'return'>('swap');
  const held = token ? holdings.byToken.get(token.address.toLowerCase()) : undefined;
  const amount = token ? parseAmount(text, token.decimals) : null;
  const debounced = useDebounced(amount, 500);
  const settled = amount !== null && debounced === amount;
  const tooMuch = amount !== null && held !== undefined && amount > held;
  const quoteQ = useSellQuote(token?.address, settled && !tooMuch && phase === 'swap' ? debounced : null);
  const q = quoteQ.data;
  useEffect(() => setAck(false), [q?.quotedAt]);
  const expired = q ? Date.parse(q.expiresAt) <= now : false;
  const onStocks = chainId === stocksChain.id;
  const quoteErr = quoteQ.error instanceof ApiError ? quoteQ.error : null;

  if (!address) return <p className="sd-warn">Connect your wallet to sell.</p>;
  if (phase === 'return') {
    return (
      <SendBack
        onFinished={() => {
          setPhase('swap');
          setText('');
          holdings.refetch();
        }}
      />
    );
  }

  return (
    <>
      <p className="sd-sub sd-stocks-home">{SELL_HOW}</p>
      {holdings.quote !== undefined && holdings.quote >= MIN_RETURN ? (
        <div className="sd-sub sd-stock-note" role="status">
          You have {formatMicros(holdings.quote)} {QUOTE_TOKEN.symbol} on {STOCKS_CHAIN_NAME} (from a sale or a
          refund).{' '}
          <button type="button" className="sd-link" onClick={() => setPhase('return')}>
            Send it back as USDC
          </button>
        </div>
      ) : null}
      <fieldset className="sd-field">
        <legend>Stock Token</legend>
        <div className="sd-seg" role="radiogroup" aria-label="Stock Token to sell">
          {stocks.map((s) => (
            <button
              key={s.address}
              type="button"
              role="radio"
              aria-checked={s.address === tokenAddr}
              onClick={() => {
                setTokenAddr(s.address);
                setText('');
              }}
              title={s.name}
            >
              {s.symbol}
            </button>
          ))}
        </div>
        {token ? (
          <small className="sd-sub">
            You hold {held === undefined ? '…' : formatUnitsTrim(held, token.decimals)} {token.symbol} on{' '}
            {STOCKS_CHAIN_NAME}
          </small>
        ) : null}
      </fieldset>
      <div className="sd-field">
        <label htmlFor="sell-amount">Sell ({token?.symbol ?? 'tokens'})</label>
        <div className="sd-amount-row">
          <input
            id="sell-amount"
            className="sd-input"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {token && held !== undefined && held > 0n ? (
            <button
              type="button"
              className="sd-link"
              onClick={() => setText(formatUnitsTrim(held, token.decimals, token.decimals).replaceAll(',', ''))}
            >
              Max
            </button>
          ) : null}
        </div>
      </div>
      {token && text !== '' && amount === null ? (
        <p className="sd-warn">Enter an amount with up to {token.decimals} decimals.</p>
      ) : null}
      {tooMuch ? <p className="sd-warn">That is more {token?.symbol} than you hold.</p> : null}
      {quoteQ.isFetching ? <Skeleton height={96} /> : null}
      {quoteQ.isError && !quoteQ.isFetching ? (
        <p className="sd-warn" role="alert">
          {quoteErr?.code === 'INSUFFICIENT_LIQUIDITY'
            ? 'Not enough liquidity for this size right now. Try a smaller amount.'
            : `Could not get a quote. ${quoteQ.error instanceof Error ? quoteQ.error.message : ''}`}{' '}
          <button type="button" className="sd-link" onClick={() => void quoteQ.refetch()}>
            Retry
          </button>
        </p>
      ) : null}
      {q && token && !quoteQ.isFetching ? (
        <div className="sd-quote">
          <dl className="sd-kv">
            <div>
              <dt>You receive (est.)</dt>
              <dd>
                {formatMicros(BigInt(q.amountOutMicros))} {QUOTE_TOKEN.symbol}, then USDC through Relay
              </dd>
            </div>
            <div>
              <dt>Minimum from the sale</dt>
              <dd>
                {formatMicros(BigInt(q.minOutMicros))} {QUOTE_TOKEN.symbol}
              </dd>
            </div>
            <div>
              <dt>Price impact</dt>
              <dd data-warn={q.warnImpact}>{pct(q.priceImpactBps)}</dd>
            </div>
            <div>
              <dt>Pool fee (separate)</dt>
              <dd>{pct(q.feeBps)}</dd>
            </div>
          </dl>
          {q.needsGas ? <p className="sd-warn">{NEEDS_GAS}</p> : null}
          {q.warnImpact ? (
            <div className="sd-warn" role="alert">
              <strong>High price impact.</strong> This size moves the pool price by more than 2%.
              <label className="sd-check">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                <span>I understand and want to sell anyway</span>
              </label>
            </div>
          ) : null}
          {expired ? (
            <div className="sd-warn" role="status">
              This quote expired before signing.{' '}
              <button type="button" className="sd-link" onClick={() => void quoteQ.refetch()}>
                Refresh quote
              </button>
            </div>
          ) : onStocks ? (
            <StepRunner
              key={q.quotedAt}
              steps={q.steps}
              labels={{ approve: `Approve ${token.symbol}`, swap: `Sell ${token.symbol}` }}
              disabled={q.warnImpact && !ack}
              onDone={() => {
                holdings.refetch();
                setPhase('return');
              }}
            />
          ) : (
            <SwitchTo to={stocksChain} />
          )}
        </div>
      ) : null}
      <p className="sd-sub sd-disclosure">{STOCK_DISCLOSURE}</p>
    </>
  );
}
