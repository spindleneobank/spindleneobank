import { stocksChain } from '@spindle/shared/stocksChain';
import { useAccount, useSwitchChain } from 'wagmi';
import { CTA } from '../../components/CTA';
import { useToast } from '../../components/Toast';
import { chain } from '../../config';

/** Wrong-chain banner: wallet actions stay blocked until the wallet is on the configured chain. */
export function useWrongChain() {
  const { isConnected, chainId } = useAccount();
  return isConnected && chainId !== undefined && chainId !== chain.id;
}

export function WrongChainBanner() {
  const wrong = useWrongChain();
  const { chainId } = useAccount();
  const { switchChainAsync, isPending } = useSwitchChain();
  const { toast } = useToast();
  if (!wrong) return null;
  return (
    <div className="sd-banner" role="alert">
      <span>
        {chainId === stocksChain.id
          ? `Your wallet is on ${stocksChain.name}, which is only used to sell Stock Tokens. Switch back for everything else.`
          : 'Your wallet is on the wrong network. Wallet actions are paused until you switch.'}
      </span>
      <CTA
        variant="secondary"
        icon=""
        disabled={isPending}
        onClick={() =>
          void switchChainAsync({ chainId: chain.id }).catch(() =>
            toast(`Could not switch network. Switch to ${chain.name} in your wallet.`, 'error'),
          )
        }
      >
        Switch to {chain.name}
      </CTA>
    </div>
  );
}

/** Chain status for the crumb bar: ok on the app chain, warning otherwise. */
export function ChainStatus() {
  const wrong = useWrongChain();
  const { chainId } = useAccount();
  return (
    <span className={`sd-chain${wrong ? ' is-wrong' : ''}`}>
      {wrong ? (chainId === stocksChain.id ? stocksChain.name : 'Wrong network') : chain.name}
    </span>
  );
}
