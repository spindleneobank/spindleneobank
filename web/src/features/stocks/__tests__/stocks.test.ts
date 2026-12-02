import * as api from '@spindle/shared/api';
import { beforeEach, describe, expect, it } from 'vitest';
import { mockFetch } from '../../../api/mock/mock';
import { STOCKS_HOME } from '../copy';
import { describeRequest } from '../RelayProgress';

const NVDA = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
const setUrl = (q: string) => window.history.replaceState(null, '', `/dashboard/payments${q}`);

describe('stock mock fixtures match the shared schemas', () => {
  beforeEach(() => {
    sessionStorage.setItem(
      'spindle-mock-session',
      JSON.stringify({ address: `0x${'1'.repeat(40)}`, freshUntil: Date.now() + 60_000 }),
    );
    setUrl('');
  });

  it('buy, sell, send back and request status', async () => {
    const buy = api.PostStockBuyRes.parse(
      await mockFetch('POST', '/v1/app/stocks/buy', { token: NVDA, amountMicros: '5000000' }),
    );
    expect(buy.steps.map((s) => s.id)).toEqual(['approve', 'deposit']);
    expect(BigInt(buy.payMicros)).toBeGreaterThan(5_000_000n);
    api.PostStockSellRes.parse(await mockFetch('POST', '/v1/app/stocks/sell', { token: NVDA, amount: '10' }));
    const back = api.PostStockReturnRes.parse(await mockFetch('POST', '/v1/app/stocks/return', {}));
    const tx = `0x${'2'.repeat(64)}`;
    const first = api.GetStockRequestRes.parse(
      await mockFetch('GET', `/v1/app/stocks/requests/${back.requestId}?tx=${tx}`, undefined),
    );
    expect(first.final).toBe(false);
    const second = api.GetStockRequestRes.parse(
      await mockFetch('GET', `/v1/app/stocks/requests/${back.requestId}?tx=${tx}`, undefined),
    );
    expect(second.state).toBe('success');
  });

  it('?stocks=off: /me reports the switch off, the list is empty and actions answer 409', async () => {
    setUrl('?stocks=off');
    const me = api.GetMeRes.parse(await mockFetch('GET', '/v1/app/me', undefined));
    expect(me.features?.stocks).toBe(false);
    expect(await mockFetch('GET', '/v1/app/stocks', undefined)).toEqual([]);
    await expect(mockFetch('POST', '/v1/app/stocks/buy', { token: NVDA, amountMicros: '5000000' })).rejects.toMatchObject(
      { code: 'STOCKS_DISABLED', status: 409 },
    );
    setUrl('');
    expect(api.GetMeRes.parse(await mockFetch('GET', '/v1/app/me', undefined)).features?.stocks).toBe(true);
  });
});

describe('copy', () => {
  it('says where stocks are held and how a buy is routed', () => {
    expect(STOCKS_HOME).toContain('at your same address');
    expect(STOCKS_HOME).toContain('through Relay');
  });

  it('describes each Relay state, and only a final failure as stuck', () => {
    expect(describeRequest(undefined, 'done').tone).toBe('wait');
    expect(describeRequest({ state: 'success', final: true, inTxHashes: [], txHashes: [] }, 'done')).toEqual({
      text: 'done',
      tone: 'ok',
    });
    expect(describeRequest({ state: 'refund', final: true, inTxHashes: [], txHashes: [] }, 'done').tone).toBe('bad');
    expect(describeRequest({ state: 'failure', final: false, inTxHashes: [], txHashes: [] }, 'done').tone).toBe(
      'wait',
    );
    expect(describeRequest({ state: 'failure', final: true, inTxHashes: [], txHashes: [] }, 'done').tone).toBe('bad');
  });
});
