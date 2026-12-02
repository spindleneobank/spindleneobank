import { expect, test } from 'bun:test';
import { APP_CHAIN_ID, chainFor, chainName, elysium, KNOWN, LOCAL_FORK_CHAIN_ID } from './chain';
import { NETWORK, networkFor } from './x402';

test('elysium is the real chain; the dev fork gets its own id and a readable name', () => {
  expect(elysium.id).toBe(APP_CHAIN_ID);
  expect(APP_CHAIN_ID).toBe(99901);
  expect(chainName(APP_CHAIN_ID)).toBe('Elysium');
  expect(chainFor(LOCAL_FORK_CHAIN_ID).id).toBe(31337);
  expect(chainFor(LOCAL_FORK_CHAIN_ID).name).toBe('Elysium (local fork)');
  expect(networkFor(LOCAL_FORK_CHAIN_ID)).toBe('eip155:31337');
  expect(NETWORK).toBe('eip155:99901');
});

test('gas is HYPE on the app chain and on its fork', () => {
  for (const id of [APP_CHAIN_ID, LOCAL_FORK_CHAIN_ID]) {
    expect(chainFor(id).nativeCurrency).toEqual({ name: 'HYPE', symbol: 'HYPE', decimals: 18 });
    expect(chainFor(id).contracts?.multicall3?.address).toBe('0xcA11bde05977b3631167028862bE2a173976CA11');
  }
  expect(KNOWN.USDC).toBe('0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65');
});
