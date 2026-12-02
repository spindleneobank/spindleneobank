import { STOCKS_CHAIN_NAME } from '@spindle/shared/stocksChain';

/** Where stocks live and how a buy gets there. Shown on every buy. */
export const STOCKS_HOME =
  'Stocks are held on Robinhood Chain at your same address. Buying routes USDC through Relay (about a second, ~$0.13 in fees).';

export const SELL_HOW = `Selling happens on ${STOCKS_CHAIN_NAME}: your wallet switches network, you sign the sale, then Relay sends the proceeds back to you as USDC.`;

export const NEEDS_GAS = `You need a little ETH on ${STOCKS_CHAIN_NAME} to pay gas for selling. Your first buy adds about $2 of it when you hold none.`;

export const STOCK_DISCLOSURE =
  'Stock Tokens are debt instruments with no shareholder rights; not available to US/UK/CA/CH persons.';
