import { expect, test } from 'bun:test';
import { APP_CHAIN_ID, KNOWN } from '@spindle/shared/chain';
import { ConfigError, loadConfig } from './config';

test('defaults load', () => {
  const { config, secrets } = loadConfig({});
  expect(config.PORT).toBe(8080);
  expect(config.CHAIN_ID).toBe(APP_CHAIN_ID);
  expect(config.RELAY_ORIGIN_CHAIN_ID).toBe(APP_CHAIN_ID);
  expect(config.PUBLIC_RPC_URL).toBe('https://rpc.elysium.kinetiq.xyz');
  expect(config.ALCHEMY_NETWORK).toBe('elysium-mainnet');
  expect(config.USDC_ADDRESS).toBe(KNOWN.USDC);
  expect(config.ERC8004_IDENTITY_ADDRESS).toBeUndefined();
  expect(config.INDEXER_CONFIRMATIONS).toBe(150);
  expect(config.EPOCH_SECONDS).toBe(3600);
  expect(config.CLAIM_DELAY_SECONDS).toBe(3600);
  expect(config.ROLE).toBe('api');
  expect('KEEPER_PRIVATE_KEY' in config).toBe(false);
  expect(secrets.ALCHEMY_API_KEYS).toEqual([]);
});

test('an empty USDC_ADDRESS falls back to the known token', () => {
  expect(loadConfig({ USDC_ADDRESS: '' }).config.USDC_ADDRESS).toBe(KNOWN.USDC);
  const other = '0x00000000000000000000000000000000000000c1';
  expect(loadConfig({ USDC_ADDRESS: other }).config.USDC_ADDRESS).toBe(other);
});

test('invalid values report names only', () => {
  const bad = 'SUPERSECRETVALUE';
  try {
    loadConfig({ PORT: bad, USDC_ADDRESS: '0xABC', ROLE: 'x' });
    throw new Error('should fail');
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    const msg = (e as Error).message;
    expect(msg).toContain('PORT');
    expect(msg).toContain('USDC_ADDRESS');
    expect(msg).toContain('ROLE');
    expect(msg).not.toContain(bad);
    expect(msg).not.toContain('0xABC');
  }
});

test('csv and booleans', () => {
  const { config } = loadConfig({ CORS_ORIGINS: 'a, b,,c', COOKIE_SECURE: 'true' });
  expect(config.CORS_ORIGINS).toEqual(['a', 'b', 'c']);
  expect(config.COOKIE_SECURE).toBe(true);
});
