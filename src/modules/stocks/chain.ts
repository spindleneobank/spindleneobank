import { createStocksClient } from '@spindle/shared/stocksChain';
import { config } from '../../config';
import { AppError } from '../../lib/errors';

/** Every stock read goes through this client (the stocks chain), never the app-chain client. Test seam. */
export const stocksRead = { client: createStocksClient(config.STOCKS_RPC_URLS) };

/** Mutable view of the stocks switches so tests can flip them. */
export const stocksSettings = {
  enabled: config.STOCKS_ENABLED,
  /**
   * A buy adds Relay's gas top-up (about $2 of the stocks chain's native token, delivered with the stock) when the
   * user holds less than this there. Selling later takes 4 transactions there (approve, swap, approve, deposit), about
   * 400k gas: at 0.02 gwei that is 0.000008 ETH, so 0.0005 leaves a wide margin for gas spikes.
   */
  topupBelowWei: 500_000_000_000_000n,
  /** Below this native balance a sell warns that the user needs gas on the stocks chain first. */
  sellMinNativeWei: 50_000_000_000_000n,
};

export function requireStocksEnabled(): void {
  if (!stocksSettings.enabled) {
    throw new AppError('STOCKS_DISABLED', 'Stock Tokens are turned off right now.', 409);
  }
}
