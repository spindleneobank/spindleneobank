import { useState } from 'react';
import type { Address, Hash, Hex, TransactionReceipt } from 'viem';
import { TxStepButton } from '../card-funding/TxStepButton';
import type { StockStep } from './api';

const LABELS: Record<string, string> = {
  approve: 'Approve',
  deposit: 'Send through Relay',
  swap: 'Sell',
};

/**
 * Prebuilt wallet transactions signed one after the other: each button unlocks once the previous one is confirmed.
 * `onBroadcast` fires with the step id as soon as the wallet returns a hash; `onDone` after the last receipt.
 */
export function StepRunner({
  steps,
  labels = {},
  disabled,
  onBroadcast,
  onDone,
}: {
  steps: StockStep[];
  labels?: Record<string, string>;
  disabled?: boolean;
  onBroadcast?: (stepId: string, hash: Hash) => void;
  onDone?: (receipt: TransactionReceipt) => void;
}) {
  const items = steps.flatMap((s) => s.items.map((tx) => ({ id: s.id, tx })));
  const [confirmed, setConfirmed] = useState(0);
  return (
    <div className="sd-tx-row">
      {items.map(({ id, tx }, i) => (
        <TxStepButton
          key={`${id}-${i}`}
          label={`${items.length > 1 ? `${i + 1}. ` : ''}${labels[id] ?? LABELS[id] ?? id}`}
          tx={{ to: tx.to as Address, data: tx.data as Hex, value: tx.value, chainId: tx.chainId }}
          variant={i === confirmed ? 'primary' : 'secondary'}
          disabled={disabled || i !== confirmed}
          onBroadcast={(h) => onBroadcast?.(id, h)}
          onConfirmed={(r) => {
            setConfirmed(i + 1);
            if (i === items.length - 1) onDone?.(r);
          }}
        />
      ))}
    </div>
  );
}
