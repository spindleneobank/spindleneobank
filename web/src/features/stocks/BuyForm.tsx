import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError } from '../../api/errors';
import { CTA } from '../../components/CTA';
import { formatMicros } from '../../components/Money';
import { Skeleton } from '../../components/Skeleton';
import { useUsdcBalance } from '../card-funding/api';
import { formatUnitsTrim, parseAmount } from '../card-funding/lib';
import { useDebounced } from '../payments/queries';
import { useNow } from '../shell/ui';
import { type StockBuy, useBuyQuote, useStockHoldings } from './api';
import { STOCK_DISCLOSURE, STOCKS_HOME } from './copy';
import { RelayProgress } from './RelayProgress';
import { StepRunner } from './StepRunner';

export type Stock = { address: string; symbol: string; name: string; decimals: number; poolFee: number };

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;

function QuoteDetails({ q, token }: { q: StockBuy; token: Stock }) {
  return (
    <dl className="sd-kv">
      <div>
        <dt>You pay</dt>
        <dd>{formatMicros(BigInt(q.payMicros))} USDC</dd>
      </div>
      <div>
        <dt>You receive (est.)</dt>
        <dd>
          {formatUnitsTrim(BigInt(q.amountOut), token.decimals)} {token.symbol}
        </dd>
      </div>
      <div>
        <dt>Minimum received</dt>
        <dd>
          {formatUnitsTrim(BigInt(q.minOut), token.decimals)} {token.symbol}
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
      <div>
        <dt>Relay fee</dt>
        <dd>about ${Number(q.relayFeeUsd).toFixed(2)}</dd>
      </div>
      {q.gasTopup ? (
        <div>
          <dt>Gas for selling later</dt>
          <dd>about ${Number(q.gasTopup.usd).toFixed(2)}</dd>
        </div>
      ) : null}
      <div>
        <dt>Time</dt>
        <dd>about {q.timeEstimateSec} s</dd>
      </div>
    </dl>
  );
}

/**
 * Buy a Stock Token with wallet USDC on the app chain: one Relay request (approve USDC if needed, then the deposit).
 * Relay buys the token on the stocks chain and delivers it to the same address.
 */
export function BuyForm({
  stocks,
  initialToken,
  initialAmount,
  locked,
  onBought,
}: {
  stocks: Stock[];
  initialToken?: string;
  initialAmount?: string;
  locked?: boolean;
  onBought?: (depositHash: `0x${string}`) => void;
}) {
  const qc = useQueryClient();
  const now = useNow();
  const bal = useUsdcBalance();
  const holdings = useStockHoldings(
    bal.address,
    stocks.map((s) => s.address),
  );
  const [tokenAddr, setTokenAddr] = useState(
    stocks.find((s) => s.address.toLowerCase() === initialToken?.toLowerCase())?.address ??
      stocks[0]?.address ??
      '',
  );
  const token = stocks.find((s) => s.address === tokenAddr);
  const [text, setText] = useState(initialAmount ?? '');
  const [ack, setAck] = useState(false);
  const [sent, setSent] = useState<{ requestId: string; tx: `0x${string}`; q: StockBuy } | null>(null);
  const [final, setFinal] = useState<string | null>(null);

  const micros = parseAmount(text, 6);
  const debounced = useDebounced(micros, 500);
  const settled = micros !== null && debounced === micros;
  const tooSmall = micros !== null && micros > 0n && micros < 1_000_000n;
  const short = micros !== null && bal.data !== undefined && micros > bal.data;
  const quoteQ = useBuyQuote(
    token?.address,
    settled && !short && !tooSmall && !sent && bal.connected ? debounced : null,
  );
  const q = quoteQ.data;
  useEffect(() => setAck(false), [q?.quotedAt]);
  const expired = q ? Date.parse(q.expiresAt) <= now : false;
  const payShort = q && bal.data !== undefined && BigInt(q.payMicros) > bal.data;
  const quoteErr = quoteQ.error instanceof ApiError ? quoteQ.error : null;
  const held = token ? holdings.byToken.get(token.address.toLowerCase()) : undefined;

  if (sent && token) {
    return (
      <div className="sd-buy-sent">
        <RelayProgress
          requestId={sent.requestId}
          tx={sent.tx}
          originIsApp
          doneText={`Done. ${token.symbol} is at your address on Robinhood Chain.`}
          onFinal={(r) => {
            setFinal(r.state);
            holdings.refetch();
            void bal.refetch();
            void qc.invalidateQueries({ queryKey: ['readContract'] });
            if (r.state === 'success') onBought?.(sent.tx);
          }}
        />
        {final === 'success' ? (
          <p className="sd-sub">
            You hold{' '}
            {held === undefined ? '…' : `${formatUnitsTrim(held, token.decimals)} ${token.symbol}`} on Robinhood
            Chain. Sell from the Sell tab.
          </p>
        ) : null}
        {final && !locked ? (
          <CTA
            variant="secondary"
            icon=""
            onClick={() => {
              setSent(null);
              setFinal(null);
              setText('');
            }}
          >
            Buy again
          </CTA>
        ) : null}
      </div>
    );
  }

  return (
    <>
      <p className="sd-sub sd-stocks-home">{STOCKS_HOME}</p>
      <p className="sd-sub">
        Wallet USDC:{' '}
        <strong>
          {!bal.connected
            ? 'connect your wallet'
            : bal.data === undefined
              ? '…'
              : `${formatMicros(bal.data)} USDC`}
        </strong>
        {token && held !== undefined ? (
          <>
            {' · '}
            {token.symbol}: {formatUnitsTrim(held, token.decimals)}
          </>
        ) : null}
      </p>
      <fieldset className="sd-field">
        <legend>Stock Token</legend>
        <div className="sd-seg" role="radiogroup" aria-label="Stock Token">
          {stocks.map((s) => (
            <button
              key={s.address}
              type="button"
              role="radio"
              aria-checked={s.address === tokenAddr}
              disabled={locked && s.address !== tokenAddr}
              onClick={() => setTokenAddr(s.address)}
              title={s.name}
            >
              {s.symbol}
            </button>
          ))}
        </div>
        {token ? <small className="sd-sub">{token.name}</small> : null}
      </fieldset>
      <div className="sd-field">
        <label htmlFor="buy-amount">Buy for (USDC)</label>
        <div className="sd-amount-row">
          <input
            id="buy-amount"
            className="sd-input"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={text}
            readOnly={locked}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <small className="sd-sub">Relay's fee comes on top. The quote shows the total.</small>
      </div>
      {text !== '' && micros === null ? <p className="sd-warn">Enter an amount with up to 6 decimals.</p> : null}
      {tooSmall ? <p className="sd-warn">The smallest buy is 1 USDC.</p> : null}
      {!bal.connected ? <p className="sd-warn">Connect your wallet to get a quote.</p> : null}
      {short ? (
        <p className="sd-warn" role="alert">
          Not enough USDC in your wallet. You have {formatMicros(bal.data ?? 0n)} USDC.
        </p>
      ) : null}

      {quoteQ.isFetching || (micros !== null && !settled && bal.connected && !short && !tooSmall) ? (
        <Skeleton height={96} />
      ) : null}
      {quoteQ.isError && !quoteQ.isFetching ? (
        <p className="sd-warn" role="alert">
          {quoteErr?.code === 'INSUFFICIENT_LIQUIDITY'
            ? 'Not enough liquidity for this size right now. Try a smaller amount or keep USDC.'
            : `Could not get a quote. ${quoteQ.error instanceof Error ? quoteQ.error.message : ''}`}{' '}
          <button type="button" className="sd-link" onClick={() => void quoteQ.refetch()}>
            Retry
          </button>
        </p>
      ) : null}

      {q && token && !quoteQ.isFetching ? (
        <div className="sd-quote">
          <QuoteDetails q={q} token={token} />
          {q.gasTopup ? (
            <p className="sd-sub">
              You hold almost no ETH on Robinhood Chain, so this buy adds about ${Number(q.gasTopup.usd).toFixed(2)}{' '}
              of it for the gas you need to sell later.
            </p>
          ) : null}
          <p className="sd-sub">
            If the price moves past the minimum before Relay fills, the purchase does not happen and Relay refunds you.
          </p>
          {payShort ? (
            <p className="sd-warn" role="alert">
              This buy needs {formatMicros(BigInt(q.payMicros))} USDC with fees. Lower the amount.
            </p>
          ) : null}
          {q.warnImpact ? (
            <div className="sd-warn" role="alert">
              <strong>High price impact.</strong> This size moves the pool price by more than 2%. Consider a smaller
              amount or keeping USDC.
              <label className="sd-check">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                <span>I understand and want to buy anyway</span>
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
          ) : (
            <StepRunner
              key={q.requestId}
              steps={q.steps}
              labels={{ approve: 'Approve USDC', deposit: `Buy ${token.symbol}` }}
              disabled={!!payShort || (q.warnImpact && !ack)}
              onDone={(r) => setSent({ requestId: q.requestId, tx: r.transactionHash, q })}
            />
          )}
        </div>
      ) : null}
      <p className="sd-sub sd-disclosure">{STOCK_DISCLOSURE}</p>
    </>
  );
}
