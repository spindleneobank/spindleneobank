import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { alertSettings, sendAlert } from './alerts';
import { logger } from './logger';
import { closeRedis, getRedis } from './redis';

const saved = { ...alertSettings };
let sent: { url: string; body: string }[] = [];
const key = () => `test-${crypto.randomUUID()}`;
const TOKEN = '123456:test-token';

beforeEach(() => {
  sent = [];
  alertSettings.url = 'https://hooks.test/x';
  alertSettings.telegramToken = '';
  alertSettings.telegramChatIds = [];
  alertSettings.telegramApi = 'https://tg.test';
  alertSettings.fetch = async (url, init) => {
    sent.push({ url, body: String(init.body) });
    return new Response('ok');
  };
});
afterEach(() => Object.assign(alertSettings, saved));
afterAll(closeRedis);

test('posts once per key per window', async () => {
  const k = key();
  expect(await sendAlert(k, 'critical', 'root mismatch', { epoch: '5' })).toBe(true);
  expect(await sendAlert(k, 'critical', 'root mismatch', { epoch: '5' })).toBe(false);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]?.body as string).text).toContain('root mismatch');
  await getRedis().del(`alert:webhook:${k}`);
  expect(await sendAlert(k, 'critical', 'root mismatch')).toBe(true);
});

test('without a channel it only logs', async () => {
  alertSettings.url = '';
  expect(await sendAlert(key(), 'warning', 'x')).toBe(false);
  alertSettings.telegramChatIds = ['42'];
  expect(await sendAlert(key(), 'warning', 'x')).toBe(false); // chat ids without a bot token
  expect(sent).toHaveLength(0);
});

test('a failing webhook never throws into the caller', async () => {
  alertSettings.fetch = async () => {
    throw new Error('down');
  };
  expect(await sendAlert(key(), 'critical', 'x')).toBe(false);
  alertSettings.fetch = async () => new Response('no', { status: 500 });
  expect(await sendAlert(key(), 'critical', 'x')).toBe(false);
});

test('a failed delivery is retried on the next call instead of muted for the window', async () => {
  const k = key();
  alertSettings.fetch = async () => new Response('no', { status: 502 });
  expect(await sendAlert(k, 'critical', 'bad root')).toBe(false);
  alertSettings.fetch = async (url, init) => {
    sent.push({ url, body: String(init.body) });
    return new Response('ok');
  };
  expect(await sendAlert(k, 'critical', 'bad root')).toBe(true);
  expect(sent).toHaveLength(1);
});

test('telegram: sendMessage to the chat with the bot token', async () => {
  alertSettings.url = '';
  alertSettings.telegramToken = TOKEN;
  alertSettings.telegramChatIds = ['-1001234567890'];
  expect(await sendAlert(key(), 'critical', 'On-chain root differs', { epoch: '9' })).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.url).toBe(`https://tg.test/bot${TOKEN}/sendMessage`);
  const body = JSON.parse(sent[0]?.body as string);
  expect(body.chat_id).toBe('-1001234567890');
  expect(body.text).toContain('[spindle critical] On-chain root differs');
  expect(body.text).toContain('"epoch":"9"');
});

test('telegram: a long message is cut under the 4096-character limit', async () => {
  alertSettings.url = '';
  alertSettings.telegramToken = TOKEN;
  alertSettings.telegramChatIds = ['42'];
  expect(await sendAlert(key(), 'warning', 'x'.repeat(10_000))).toBe(true);
  expect(JSON.parse(sent[0]?.body as string).text.length).toBeLessThanOrEqual(4096);
});

test('every configured channel gets the alert; one failing does not stop the others', async () => {
  alertSettings.telegramToken = TOKEN;
  alertSettings.telegramChatIds = ['1', '2'];
  const k = key();
  alertSettings.fetch = async (url, init) => {
    sent.push({ url, body: String(init.body) });
    if (String(init.body).includes('"chat_id":"2"')) return new Response('no', { status: 403 });
    return new Response('ok');
  };
  expect(await sendAlert(k, 'critical', 'bad root')).toBe(true);
  expect(sent.map((s) => s.url).sort()).toEqual([
    'https://hooks.test/x',
    `https://tg.test/bot${TOKEN}/sendMessage`,
    `https://tg.test/bot${TOKEN}/sendMessage`,
  ]);
  // delivered channels stay deduped; only the failed chat is tried again
  sent = [];
  alertSettings.fetch = async (url, init) => {
    sent.push({ url, body: String(init.body) });
    return new Response('ok');
  };
  expect(await sendAlert(k, 'critical', 'bad root')).toBe(true);
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0]?.body as string).chat_id).toBe('2');
});

test('a telegram error never logs the bot token', async () => {
  alertSettings.url = '';
  alertSettings.telegramToken = TOKEN;
  alertSettings.telegramChatIds = ['42'];
  const spy = spyOn(logger, 'error');
  alertSettings.fetch = async (url) => {
    throw new Error(`connect failed for ${url}`);
  };
  try {
    expect(await sendAlert(key(), 'critical', 'x')).toBe(false);
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).toContain('could not deliver alert');
    expect(logged).toContain('<token>');
    expect(logged).not.toContain(TOKEN);
  } finally {
    spy.mockRestore();
  }
});
