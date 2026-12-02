import { useState } from 'react';
import { EmptyState } from '../../components/EmptyState';
import { Skeleton } from '../../components/Skeleton';
import { useStocksEnabled } from '../stocks/api';
import { BuyForm } from '../stocks/BuyForm';
import { SellForm } from '../stocks/SellForm';
import { Boundary } from '../shell/ui';
import { useStocks } from './queries';

export { STOCK_DISCLOSURE } from '../stocks/copy';

/**
 * Buy or sell Stock Tokens. `locked` (the split wizard) shows only the buy with a fixed amount; `onSwapped` gets the
 * buy's deposit hash once Relay has delivered the token.
 */
export function SwapForm(props: {
  initialToken?: string;
  initialAmount?: string;
  locked?: boolean;
  onSwapped?: (hash: `0x${string}`) => void;
}) {
  const enabled = useStocksEnabled();
  const stocks = useStocks();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  if (!enabled) {
    return (
      <EmptyState icon="swap" title="Stock Tokens are off">
        Stock Tokens are not available right now. Your USDC stays in your wallet.
      </EmptyState>
    );
  }
  return (
    <Boundary query={stocks} title="Stock Tokens" skeleton={<Skeleton height={220} />}>
      {(list) =>
        list.length === 0 ? (
          <EmptyState icon="swap" title="No Stock Tokens available">
            No Stock Tokens are enabled right now. Your USDC stays safely in your wallet.
          </EmptyState>
        ) : (
          <>
            {props.locked ? null : (
              <div className="sd-seg sd-stock-side" role="group" aria-label="Buy or sell">
                {(['buy', 'sell'] as const).map((s) => (
                  <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
                    {s === 'buy' ? 'Buy' : 'Sell'}
                  </button>
                ))}
              </div>
            )}
            {side === 'buy' || props.locked ? (
              <BuyForm
                stocks={list}
                initialToken={props.initialToken}
                initialAmount={props.initialAmount}
                locked={props.locked}
                onBought={props.onSwapped}
              />
            ) : (
              <SellForm stocks={list} />
            )}
          </>
        )
      }
    </Boundary>
  );
}
