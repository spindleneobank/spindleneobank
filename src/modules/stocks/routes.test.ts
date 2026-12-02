import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { setupTestDb, type TestDb } from '../../../test/db-setup';
import { type Env, jsonError } from '../../lib/http';
import { closeRedis } from '../../lib/redis';
import { dbRef, settings } from '../auth/constants';
import authRoutes from '../auth/routes';
import { createTestSession } from '../auth/testing';
import meRoutes from '../me/routes';
import { stocksSettings } from './chain';
import stocksRoutes from './routes';
import { stockDb } from './service';

const ORIGIN = 'http://localhost:7000';
const USER = '0x00000000000000000000000000000000000000b5';
const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const ID = `0x${'ab'.repeat(32)}`;

let t: TestDb;
const app = new Hono<Env>();
app.onError(jsonError);
authRoutes(app);
meRoutes(app);
stocksRoutes(app);

beforeAll(async () => {
  t = await setupTestDb();
  dbRef.db = t.db;
  stockDb.db = t.db;
  settings.corsOrigins = [ORIGIN];
  settings.allowedDomains = ['localhost:7000'];
});
afterAll(async () => {
  stocksSettings.enabled = true;
  await t.close();
  await closeRedis();
});
beforeEach(async () => {
  await t.reset();
  stocksSettings.enabled = true;
});

const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  app.request(path, {
    method,
    headers: { ...headers, origin: ORIGIN, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('STOCKS_ENABLED', () => {
  test('off: /me says so, the list is empty and every stock action answers 409 STOCKS_DISABLED', async () => {
    stocksSettings.enabled = false;
    const s = await createTestSession(USER);
    const me = (await (await call('GET', '/v1/app/me', s.headers)).json()) as { features: unknown };
    expect(me.features).toEqual({ stocks: false });
    const list = await call('GET', '/v1/app/stocks', s.headers);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([]);
    for (const [method, path, body] of [
      ['POST', '/v1/app/stocks/quote', { token: NVDA, amountInMicros: '1000000' }],
      ['POST', '/v1/app/stocks/buy', { token: NVDA, amountMicros: '5000000' }],
      ['POST', '/v1/app/stocks/sell', { token: NVDA, amount: '1000' }],
      ['POST', '/v1/app/stocks/return', {}],
      ['GET', `/v1/app/stocks/requests/${ID}`, undefined],
    ] as const) {
      const res = await call(method, path, s.headers, body);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('STOCKS_DISABLED');
    }
  });

  test('on: /me says so and the actions are reachable (an uncurated token is a 400, not a 409)', async () => {
    const s = await createTestSession(USER);
    const me = (await (await call('GET', '/v1/app/me', s.headers)).json()) as { features: unknown };
    expect(me.features).toEqual({ stocks: true });
    expect(await (await call('GET', '/v1/app/stocks', s.headers)).json()).toEqual([]);
    const buy = await call('POST', '/v1/app/stocks/buy', s.headers, { token: NVDA, amountMicros: '5000000' });
    expect(buy.status).toBe(400);
    const sell = await call('POST', '/v1/app/stocks/sell', s.headers, { token: NVDA, amount: '1000' });
    expect(sell.status).toBe(400);
    const bad = await call('GET', '/v1/app/stocks/requests/0x12', s.headers);
    expect(bad.status).toBe(400);
  });

  test('no session: 401 either way', async () => {
    stocksSettings.enabled = false;
    expect((await app.request('/v1/app/stocks')).status).toBe(401);
    expect((await app.request('/v1/app/stocks/requests/' + ID)).status).toBe(401);
  });
});
