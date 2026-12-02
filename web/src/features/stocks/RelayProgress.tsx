import { stocksExplorerTx } from '@spindle/shared/stocksChain';
import { useEffect, useRef } from 'react';
import { explorerTx } from '../../config';
import { type StockRequest, useStockRequest } from './api';

/** Where a Relay request stands, in words. */
export function describeRequest(r: StockRequest | undefined, done: string): { text: string; tone: 'wait' | 'ok' | 'bad' } {
  if (!r) return { text: 'Waiting for Relay to see your deposit…', tone: 'wait' };
  switch (r.state) {
    case 'success':
      return { text: done, tone: 'ok' };
    case 'refund':
      return { text: 'Relay could not complete this and refunded your payment to your wallet.', tone: 'bad' };
    case 'failure':
      return r.final
        ? { text: 'Relay could not complete or refund this request. Contact support with the request id.', tone: 'bad' }
        : { text: 'Relay hit a problem and is retrying or preparing a refund…', tone: 'wait' };
    case 'pending':
    case 'submitted':
      return { text: 'Relay is filling your request…', tone: 'wait' };
    case 'depositing':
      return { text: 'Relay is confirming your deposit…', tone: 'wait' };
    default:
      return { text: 'Waiting for Relay to see your deposit…', tone: 'wait' };
  }
}

/**
 * Follows one Relay request after its deposit was sent. `originIsApp` says which explorer each side's hashes belong
 * to: a buy starts on the app chain and fills on the stocks chain, a send-back the other way round.
 */
export function RelayProgress({
  requestId,
  tx,
  originIsApp,
  doneText,
  onFinal,
}: {
  requestId: string;
  tx: string;
  originIsApp: boolean;
  doneText: string;
  onFinal?: (r: StockRequest) => void;
}) {
  const q = useStockRequest(requestId, tx);
  const view = describeRequest(q.data, doneText);
  const fired = useRef(false);
  useEffect(() => {
    if (q.data?.final && !fired.current) {
      fired.current = true;
      onFinal?.(q.data);
    }
  }, [q.data, onFinal]);
  const originLink = originIsApp ? explorerTx : stocksExplorerTx;
  const destLink = originIsApp ? stocksExplorerTx : explorerTx;
  const fill = q.data?.state === 'refund' ? null : q.data?.txHashes[0];
  return (
    <div className={view.tone === 'bad' ? 'sd-warn' : 'sd-done'} role="status" data-state={q.data?.state ?? 'waiting'}>
      <strong>{view.text}</strong>
      <a className="sp-tx-link" href={originLink(tx)} target="_blank" rel="noreferrer noopener">
        View your deposit
      </a>
      {fill ? (
        <a className="sp-tx-link" href={destLink(fill)} target="_blank" rel="noreferrer noopener">
          View the fill
        </a>
      ) : null}
      <small className="sd-sub">Relay request {requestId.slice(0, 10)}…</small>
    </div>
  );
}
