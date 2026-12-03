import { describe, expect, test } from 'bun:test';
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

test('BUILD_COMMIT and BUILD_TREE accept full git ids only, anything else is null', () => {
  const commit = '7c2f97a6'.padEnd(40, '0');
  const tree = 'EE5AADD40F7AD737637BF490279033D688F62ECA';
  const ok = loadConfig({ BUILD_COMMIT: commit, BUILD_TREE: tree }).config;
  expect(ok.BUILD_COMMIT).toBe(commit);
  expect(ok.BUILD_TREE).toBe(tree.toLowerCase());
  expect(loadConfig({ BUILD_TREE: 'a'.repeat(64) }).config.BUILD_TREE).toBe('a'.repeat(64));
  for (const bad of [undefined, '', 'mainnet-test-1', '7c2f97a6', `${commit}x`, 'g'.repeat(40)]) {
    const { config } = loadConfig({ BUILD_COMMIT: bad, BUILD_TREE: bad });
    expect(config.BUILD_COMMIT).toBeNull();
    expect(config.BUILD_TREE).toBeNull();
  }
  expect(loadConfig({}).config.APP_VERSION).toBe('0.0.0');
  expect(loadConfig({ APP_VERSION: 'mainnet-test-1' }).config.APP_VERSION).toBe('mainnet-test-1');
});

describe('production needs an alert channel (audit L-1)', () => {
  const prod = { NODE_ENV: 'production' };

  test('no channel fails at startup', () => {
    try {
      loadConfig(prod);
      throw new Error('should fail');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).variables).toEqual(['ALERT_WEBHOOK_URL', 'ALERT_TELEGRAM_CHAT_ID']);
    }
  });

  test('telegram chat ids without the bot token fail', () => {
    expect(() => loadConfig({ ...prod, ALERT_TELEGRAM_CHAT_ID: '-1001234567890' })).toThrow(
      'TELEGRAM_BOT_TOKEN',
    );
  });

  test('a bot token alone is not a channel', () => {
    expect(() => loadConfig({ ...prod, TELEGRAM_BOT_TOKEN: '1:x' })).toThrow(ConfigError);
  });

  test('a webhook or telegram chat ids plus token are enough', () => {
    expect(loadConfig({ ...prod, ALERT_WEBHOOK_URL: 'https://hooks.test/x' }).config.NODE_ENV).toBe(
      'production',
    );
    const { config, secrets } = loadConfig({
      ...prod,
      ALERT_TELEGRAM_CHAT_ID: '-1001234567890, 42,@spindle_alerts',
      TELEGRAM_BOT_TOKEN: '1:x',
    });
    expect(config.ALERT_TELEGRAM_CHAT_ID).toEqual(['-1001234567890', '42', '@spindle_alerts']);
    expect(secrets.TELEGRAM_BOT_TOKEN).toBe('1:x');
    expect('TELEGRAM_BOT_TOKEN' in config).toBe(false);
  });

  test('a malformed chat id is refused', () => {
    expect(() => loadConfig({ ALERT_TELEGRAM_CHAT_ID: 'not a chat' })).toThrow('ALERT_TELEGRAM_CHAT_ID');
  });

  test('development and test need no channel', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).config.ALERT_WEBHOOK_URL).toBe('');
    expect(loadConfig({ NODE_ENV: 'test' }).config.ALERT_TELEGRAM_CHAT_ID).toEqual([]);
  });
});
