/**
 * Push alerts for things a person must act on. Every configured channel gets each alert: `ALERT_WEBHOOK_URL` (Slack
 * and Discord accept the same `text`/`content` body) and each Telegram chat in `ALERT_TELEGRAM_CHAT_ID`, sent by the
 * `TELEGRAM_BOT_TOKEN` bot. Production refuses to start without a channel (config). Everything is also logged, and
 * a failed send never affects the caller.
 *
 * One alert per key per channel per hour, so a retrying job cannot flood a channel. A failed delivery clears its
 * mark, so the next attempt retries instead of staying silent for the hour.
 */
import { config, secrets } from '../config';
import { logger } from './logger';
import { getRedis } from './redis';

export const alertSettings = {
  url: config.ALERT_WEBHOOK_URL,
  telegramToken: secrets.TELEGRAM_BOT_TOKEN,
  telegramChatIds: config.ALERT_TELEGRAM_CHAT_ID as readonly string[],
  telegramApi: 'https://api.telegram.org',
  repeatSec: 3600,
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

export type AlertLevel = 'warning' | 'critical';

type Channel = { id: string; send: (text: string) => Promise<void> };

/** Telegram refuses messages over 4096 characters. */
const TELEGRAM_MAX = 4000;

function post(url: string, body: unknown) {
  return alertSettings.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

function channels(): Channel[] {
  const out: Channel[] = [];
  const { url, telegramToken: token } = alertSettings;
  if (url)
    out.push({
      id: 'webhook',
      async send(text) {
        const res = await post(url, { text, content: text });
        if (!res.ok) throw new Error(`webhook answered ${res.status}`);
      },
    });
  if (token)
    for (const chatId of alertSettings.telegramChatIds)
      out.push({
        id: `telegram:${chatId}`,
        async send(text) {
          const res = await post(`${alertSettings.telegramApi}/bot${token}/sendMessage`, {
            chat_id: chatId,
            text: text.length > TELEGRAM_MAX ? `${text.slice(0, TELEGRAM_MAX)}…` : text,
            disable_web_page_preview: true,
          });
          if (!res.ok) throw new Error(`telegram answered ${res.status}`);
        },
      });
  return out;
}

/** Error text for the logs, with the bot token (part of the Telegram URL) removed. */
function redact(err: unknown): string {
  const text = String(err);
  const token = alertSettings.telegramToken;
  return token ? text.replaceAll(token, '<token>') : text;
}

async function deliver(channel: Channel, key: string, text: string): Promise<boolean> {
  const mark = `alert:${channel.id}:${key}`;
  try {
    const first = await getRedis().set(mark, '1', 'EX', alertSettings.repeatSec, 'NX');
    if (first !== 'OK') return false;
  } catch (err) {
    // better a repeated alert than none: send without the dedupe mark
    logger.warn({ err: redact(err), alert: key, channel: channel.id }, 'alert dedupe unavailable');
  }
  try {
    await channel.send(text);
    return true;
  } catch (err) {
    logger.error({ err: redact(err), alert: key, channel: channel.id }, 'could not deliver alert');
    await getRedis()
      .del(mark)
      .catch(() => undefined);
    return false;
  }
}

/**
 * `key` decides what counts as the same alert: put whatever makes a new incident distinct in it (an epoch and its
 * root, not just a kind). Details must not hold secrets or buyer content. True when at least one channel delivered.
 */
export async function sendAlert(
  key: string,
  level: AlertLevel,
  message: string,
  details: Record<string, unknown> = {},
): Promise<boolean> {
  const line = { alert: key, ...details };
  if (level === 'critical') logger.error(line, message);
  else logger.warn(line, message);
  const targets = channels();
  if (targets.length === 0) return false;
  const text = `[spindle ${level}] ${message}\n${JSON.stringify(details)}`;
  const sent = await Promise.all(targets.map((channel) => deliver(channel, key, text)));
  return sent.some(Boolean);
}
