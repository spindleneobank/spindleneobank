import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { APP_CHAIN_ID, KNOWN } from '@spindle/shared/chain';
import { eq } from 'drizzle-orm';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  parseAbi,
  type TransactionReceipt,
} from 'viem';
import { cardOperations, relayOrders } from '../../db/schema';
import { closeQueues } from '../../lib/queue';
import { closeRedis } from '../../lib/redis';
import { dbRef } from '../auth/constants';
import { provider } from '../cards/provider';
import { processOneEvent, submitOne } from '../cards/reconcile';
import { invoiceOf } from '../cards/service';
import { cardSettings } from '../cards/settings';
import { bootCards, type Kit } from '../cards/testkit';
import {
  isRelayPath,
  quote,
  type RelayQuote,
  RelayQuoteResponse,
  relayDeps,
  status as relayStatus,
  trackRequest,
} from './client';
import v2Fixture from './fixtures/quote-v2-usdc-to-bsc-usdt.json';
import v3Fixture from './fixtures/quote-v3-usdc-to-bsc-usdt.json';
import { assertQuoteIsSafe, chainDeps, createRelayQuote, markSubmitted, pollRelayOrders } from './orders';
import { stubAbi } from './stub';

const STUB = '0x11dc91d71c05d82f0232493d814a6af41a229b4c';
const USDC = KNOWN.USDC;
let seq = 0;
let REQ = `0x${'ab'.repeat(32)}`;
let kit: Kit;
const realFetch = relayDeps.fetch;
const realChain = { ...chainDeps };
let relayCalls: { path: string; body: any }[] = [];
let relayReply: (path: string) => { status: number; body: unknown } = () => ({
  status: 200,
  body: relayQuoteBody(),
});
let statusReply = 'success';

const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const approveData = (amount: string, spender = DEPOSITORY) =>
  encodeFunctionData({
    abi: parseAbi(['function approve(address, uint256)']),
    functionName: 'approve',
    args: [spender as `0x${string}`, BigInt(amount)],
  });

function relayQuoteBody(amountIn = '10715531') {
  seq += 1;
  REQ = `0x${seq.toString(16).padStart(64, '0')}`;
  return {
    requestId: REQ,
    steps: [
      {
        id: 'approve',
        kind: 'transaction',
        items: [{ data: { to: USDC, data: approveData(amountIn), value: '0', chainId: APP_CHAIN_ID } }],
      },
      {
        id: 'deposit',
        kind: 'transaction',
        items: [
          {
            data: {
              to: '0x4cD00E387622C35bDDB9b4C962C136462338BC31',
              data: '0xbbbb',
              value: '0',
              chainId: APP_CHAIN_ID,
            },
            check: { endpoint: `/intents/status/v3?requestId=${REQ}` },
          },
        ],
      },
    ],
    fees: { gas: { amountUsd: '0.005466' }, relayer: { amountUsd: '0.725147' } },
    details: {
      currencyIn: { amount: amountIn, currency: { address: USDC } },
      currencyOut: { amount: '10000000' },
      timeEstimate: 4,
    },
  };
}

beforeAll(async () => {
  kit = await bootCards();
  cardSettings.relayApiKey = '';
  relayDeps.fetch = (async (url: string, init?: RequestInit) => {
    const path = url.replace(cardSettings.relayApiUrl, '');
    relayCalls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (path.startsWith('/intents/status')) return Response.json({ status: statusReply });
    const r = relayReply(path);
    return Response.json(r.body, { status: r.status });
  }) as typeof relayDeps.fetch;
  Object.assign(cardSettings, { relayStubAddress: STUB, usdcAddress: USDC, originChainId: APP_CHAIN_ID });
});
afterAll(async () => {
  relayDeps.fetch = realFetch;
  Object.assign(chainDeps, realChain);
  await kit.stop();
  await closeQueues().catch(() => {});
  await closeRedis();
});
afterEach(async () => {
  relayCalls = [];
  relayReply = () => ({ status: 200, body: relayQuoteBody() });
  statusReply = 'success';
  Object.assign(chainDeps, realChain);
  Object.assign(cardSettings, { relayMode: 'live', relayApiKey: '' });
  await dbRef.db.update(cardOperations).set({ status: 'failed' }).where(eq(cardOperations.status, 'created'));
});

async function waitingIssue() {
  const addr = kit.newUser();
  const u = await kit.as(addr);
  const { operation } = (await (
    await u.call('POST', '/v1/app/cards', {
      product: 'mastercard',
      email: 'r@example.com',
      cardholderName: 'Test Holder',
    })
  ).json()) as any;
  await submitOne();
  const [op] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, operation.id));
  return { u, addr, opId: operation.id as string, inv: invoiceOf(op as never) };
}

describe('relay client', () => {
  test('uses /quote/v2 first and falls back to /quote on 404', async () => {
    relayReply = (path) =>
      path === '/quote/v2'
        ? { status: 404, body: { message: 'nope' } }
        : { status: 200, body: relayQuoteBody() };
    const out = await quote({
      user: '0x1',
      recipient: 'x',
      originChainId: APP_CHAIN_ID,
      originCurrency: USDC,
      destinationChainId: 56,
      destinationCurrency: '0x55',
      amount: '1',
    });
    expect(out.endpoint).toBe('v1');
    expect(relayCalls.map((c) => c.path)).toEqual(['/quote/v2', '/quote']);
  });

  test('maps liquidity and recipient errors, and does not retry them on /quote', async () => {
    relayReply = () => ({ status: 400, body: { errorCode: 'INSUFFICIENT_LIQUIDITY', message: 'x' } });
    await expect(
      quote({
        user: '0x1',
        recipient: 'x',
        originChainId: APP_CHAIN_ID,
        originCurrency: USDC,
        destinationChainId: 56,
        destinationCurrency: '0x55',
        amount: '1',
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_LIQUIDITY' });
    expect(relayCalls).toHaveLength(1);
    relayReply = () => ({ status: 400, body: { errorCode: 'INVALID_RECIPIENT', message: 'x' } });
    await expect(
      quote({
        user: '0x1',
        recipient: 'x',
        originChainId: APP_CHAIN_ID,
        originCurrency: USDC,
        destinationChainId: 56,
        destinationCurrency: '0x55',
        amount: '1',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  test('5xx and bad shapes -> UPSTREAM_UNAVAILABLE', async () => {
    relayReply = () => ({ status: 500, body: {} });
    await expect(
      quote({
        user: '0x1',
        recipient: 'x',
        originChainId: APP_CHAIN_ID,
        originCurrency: USDC,
        destinationChainId: 56,
        destinationCurrency: '0x55',
        amount: '1',
      }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    relayReply = () => ({ status: 200, body: { nope: true } });
    await expect(
      quote({
        user: '0x1',
        recipient: 'x',
        originChainId: APP_CHAIN_ID,
        originCurrency: USDC,
        destinationChainId: 56,
        destinationCurrency: '0x55',
        amount: '1',
      }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe('relay orders', () => {
  test('quote is EXACT_OUTPUT to the invoice address, refundTo = user, destination decimals per chain (BSC 18)', async () => {
    const { u, addr, opId, inv } = await waitingIssue();
    const res = await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`);
    expect(res.status).toBe(200);
    const q = (await res.json()) as any;
    const sent = relayCalls[0]?.body;
    expect(sent.tradeType).toBe('EXACT_OUTPUT');
    expect(sent.recipient).toBe(inv?.payAddress);
    expect(sent.user).toBe(addr);
    expect(sent.refundTo).toBe(addr);
    expect(sent.destinationChainId).toBe(56);
    expect(sent.destinationCurrency).toBe('0x55d398326f99059ff775485246999027b3197955');
    expect(sent.originCurrency).toBe(USDC);
    expect(sent.amount).toBe((BigInt(Math.round(Number(inv?.payAmount) * 1e6)) * 10n ** 12n).toString());
    expect(q.originAmountMicros).toBe('10715531');
    expect(q.feesUsd).toBe('0.730613');
    expect(q.steps.map((s: any) => s.id)).toEqual(['approve', 'deposit']);
    expect(q.steps[1].items[0].to).toBe('0x4cd00e387622c35bddb9b4c962c136462338bc31');
    const view = (await (await u.call('GET', `/v1/app/card-operations/${opId}`)).json()) as any;
    expect(view.relay.status).toBe('quoted');
    // a second quote supersedes the unsent one
    expect((await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).status).toBe(200);
    const states = (await dbRef.db.select().from(relayOrders).where(eq(relayOrders.cardOperationId, opId)))
      .map((o) => o.status)
      .sort();
    expect(states).toEqual(['expired', 'quoted']);
  });

  test('TRON top-up quote uses 6 decimals and the TRON USDT contract', async () => {
    const addr = kit.newUser();
    const u = await kit.as(addr);
    const { card, operation } = (await (
      await u.call('POST', '/v1/app/cards', {
        product: 'mastercard',
        email: 't@example.com',
        cardholderName: 'Test Holder',
      })
    ).json()) as any;
    await submitOne();
    const [first] = await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, operation.id));
    await provider.sandboxConfirm(invoiceOf(first as never)?.paymentId as string);
    await kit.mock.hooks.idle();
    for (let i = 0; i < 10; i++) if (!(await processOneEvent())) break;
    const top = (await (
      await u.call('POST', `/v1/app/cards/${card.id}/topups`, { amountUsdCents: '5000' })
    ).json()) as any;
    expect(top.operation.kind).toBe('topup');
    await submitOne();
    const [topRow] = await dbRef.db
      .select()
      .from(cardOperations)
      .where(eq(cardOperations.id, top.operation.id));
    const inv = invoiceOf(topRow as never);
    const res = await u.call('POST', `/v1/app/card-operations/${top.operation.id}/relay-quote`);
    expect(res.status).toBe(200);
    const sent = relayCalls[0]?.body;
    expect(sent.destinationChainId).toBe(728126428);
    expect(sent.destinationCurrency).toBe('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t');
    expect(sent.recipient).toBe(inv?.payAddress);
    expect(sent.amount).toBe(String(Math.round(Number(inv?.payAmount) * 1e6)));
  });

  test('unpaid, expired or foreign operations are refused', async () => {
    const { u, opId } = await waitingIssue();
    const other = await kit.as(kit.newUser());
    expect((await other.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).status).toBe(404);
    await dbRef.db.update(cardOperations).set({ status: 'processing' }).where(eq(cardOperations.id, opId));
    expect((await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).status).toBe(409);
  });

  test('stub mode rewrites targets to the depository: approve(stub) + deposit(requestId, token, amount)', async () => {
    Object.assign(cardSettings, { relayMode: 'stub' });
    const { u, opId } = await waitingIssue();
    const q = (await (await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).json()) as any;
    expect(q.steps[0].items[0].to).toBe(USDC);
    expect(q.steps[1].items[0].to).toBe(STUB);
    const dec = decodeFunctionData({ abi: stubAbi, data: q.steps[1].items[0].data });
    expect(dec.functionName).toBe('deposit');
    expect([dec.args[0], String(dec.args[1]).toLowerCase(), dec.args[2]]).toEqual([
      q.requestId,
      USDC,
      10715531n,
    ]);
  });

  test('stub mode is refused in production', async () => {
    Object.assign(cardSettings, { relayMode: 'stub', nodeEnv: 'production' });
    try {
      const { u, opId } = await waitingIssue();
      expect((await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).status).toBe(500);
    } finally {
      Object.assign(cardSettings, { nodeEnv: 'test' });
    }
  });

  test('markSubmitted verifies sender and target, and is idempotent for the same deposit', async () => {
    const { u, addr, opId } = await waitingIssue();
    const q = (await (await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).json()) as any;
    const hash = `0x${'11'.repeat(32)}`;
    chainDeps.getReceipt = (async () => ({
      status: 'success',
      from: '0x000000000000000000000000000000000000dead',
      to: q.steps[0].items[0].to,
    })) as never;
    chainDeps.getTransaction = (async () => null) as never;
    expect(
      (
        await u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
          step: 'approve',
          txHash: hash,
        })
      ).status,
    ).toBe(400);
    chainDeps.getReceipt = (async () => ({
      status: 'success',
      from: addr,
      to: q.steps[0].items[0].to,
    })) as never;
    expect(
      (
        (await (
          await u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
            step: 'approve',
            txHash: hash,
          })
        ).json()) as any
      ).status,
    ).toBe('signing');
    const dep = `0x${'22'.repeat(32)}`;
    chainDeps.getReceipt = (async () => ({
      status: 'success',
      from: addr,
      to: q.steps[1].items[0].to,
    })) as never;
    expect(
      (
        (await (
          await u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
            step: 'deposit',
            txHash: dep,
          })
        ).json()) as any
      ).status,
    ).toBe('submitted');
    expect(
      (
        await u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
          step: 'deposit',
          txHash: dep,
        })
      ).status,
    ).toBe(200);
    // another user cannot touch it
    const other = await kit.as(kit.newUser());
    expect(
      (
        await other.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
          step: 'deposit',
          txHash: dep,
        })
      ).status,
    ).toBe(404);
    // no new quote while the deposit is in flight
    expect((await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).status).toBe(409);
  });

  async function submittedOrder() {
    const w = await waitingIssue();
    const q = (await (await w.u.call('POST', `/v1/app/card-operations/${w.opId}/relay-quote`)).json()) as any;
    chainDeps.getReceipt = (async () => ({
      status: 'success',
      from: w.addr,
      to: q.steps[1].items[0].to,
    })) as never;
    await w.u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
      step: 'deposit',
      txHash: `0x${'33'.repeat(32)}`,
    });
    return { ...w, orderId: q.relayOrderId as string };
  }
  const orderStatus = async (id: string) =>
    (await dbRef.db.select().from(relayOrders).where(eq(relayOrders.id, id)))[0]?.status;
  const opStatus = async (id: string) =>
    (await dbRef.db.select().from(cardOperations).where(eq(cardOperations.id, id)))[0]?.status;

  test('polling: success -> op processing (never completed); refund keeps op; failure -> review', async () => {
    const a = await submittedOrder();
    statusReply = 'success';
    await pollRelayOrders();
    expect(await orderStatus(a.orderId)).toBe('success');
    expect(await opStatus(a.opId)).toBe('processing');

    await dbRef.db.update(cardOperations).set({ status: 'failed' }).where(eq(cardOperations.id, a.opId));
    const b = await submittedOrder();
    statusReply = 'refund';
    await pollRelayOrders();
    expect(await orderStatus(b.orderId)).toBe('refund');
    expect(await opStatus(b.opId)).toBe('awaiting_payment');

    await dbRef.db.update(cardOperations).set({ status: 'failed' }).where(eq(cardOperations.id, b.opId));
    const c = await submittedOrder();
    statusReply = 'failure';
    await pollRelayOrders();
    expect(await opStatus(c.opId)).toBe('review');
  });

  test('stub polling: StubDeposit receipt -> success, izipay mock confirmed, card issued by webhook', async () => {
    Object.assign(cardSettings, { relayMode: 'stub' });
    const w = await waitingIssue();
    const q = (await (await w.u.call('POST', `/v1/app/card-operations/${w.opId}/relay-quote`)).json()) as any;
    const dep = `0x${'44'.repeat(32)}`;
    const topics = encodeEventTopics({
      abi: stubAbi,
      eventName: 'StubDeposit',
      args: { requestId: q.requestId as `0x${string}`, sender: w.addr as `0x${string}` },
    });
    const receipt = {
      status: 'success',
      from: w.addr,
      to: STUB,
      logs: [
        {
          address: STUB,
          topics,
          data: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USDC, 10715531n]),
          blockNumber: 1n,
          transactionHash: dep,
          logIndex: 0,
          blockHash: dep,
          transactionIndex: 0,
          removed: false,
        },
      ],
    } as unknown as TransactionReceipt;
    chainDeps.getReceipt = (async () => receipt) as never;
    expect(
      (
        await w.u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
          step: 'deposit',
          txHash: dep,
        })
      ).status,
    ).toBe(200);
    await pollRelayOrders();
    expect(await orderStatus(q.relayOrderId)).toBe('success');
    await kit.mock.hooks.idle();
    for (let i = 0; i < 10; i++) if (!(await processOneEvent())) break;
    expect(await opStatus(w.opId)).toBe('completed');
    // confirm is not repeated
    await pollRelayOrders();
  });

  test('markSubmitted: invisible tx -> 409 and the order is not advanced; stale submitted orders expire', async () => {
    const { u, opId } = await waitingIssue();
    const q = (await (await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)).json()) as any;
    chainDeps.getReceipt = (async () => null) as never;
    chainDeps.getTransaction = (async () => null) as never;
    const res = await u.call('POST', `/v1/app/relay-orders/${q.relayOrderId}/submitted`, {
      step: 'deposit',
      txHash: `0x${'55'.repeat(32)}`,
    });
    expect(res.status).toBe(409);
    expect(['quoted', 'signing']).toContain((await orderStatus(q.relayOrderId)) as string);
    // a submitted order with no receipt after the timeout becomes expired (re-quotable)
    const w = await submittedOrder();
    chainDeps.getReceipt = (async () => null) as never;
    statusReply = 'waiting';
    Object.assign(cardSettings, { submittedTimeoutMs: -1 });
    try {
      await pollRelayOrders();
    } finally {
      Object.assign(cardSettings, { submittedTimeoutMs: 10 * 60_000 });
    }
    expect(await orderStatus(w.orderId)).toBe('expired');
    expect((await w.u.call('POST', `/v1/app/card-operations/${w.opId}/relay-quote`)).status).toBe(200);
  });

  test('concurrent relay-quote requests leave exactly one live quote', async () => {
    const { u, opId } = await waitingIssue();
    const results = await Promise.all(
      [1, 2, 3].map(() => u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`)),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const states = (
      await dbRef.db.select().from(relayOrders).where(eq(relayOrders.cardOperationId, opId))
    ).map((o) => o.status);
    expect(states.filter((s) => s === 'quoted')).toHaveLength(1);
  });
});

describe('L-6: a live quote is checked before the user signs it', () => {
  const DEAD = '0x000000000000000000000000000000000000dEaD';
  const dest = ['10000000', 6] as const; // a $10 invoice
  const base = () => RelayQuoteResponse.parse(relayQuoteBody());
  const refused = (mutate: (q: RelayQuote) => void) => {
    const q = base();
    mutate(q);
    expect(() => assertQuoteIsSafe(q, ...dest)).toThrow('invalid quote');
  };
  const dep = (q: RelayQuote) =>
    (q.steps[1] as RelayQuote['steps'][number]).items[0]?.data as {
      to: string;
      value: string;
      chainId: number;
    };
  const app = (q: RelayQuote) =>
    (q.steps[0] as RelayQuote['steps'][number]).items[0]?.data as { to: string; data: string };

  test('control: a normal quote passes', () => {
    expect(() => assertQuoteIsSafe(base(), ...dest)).not.toThrow();
  });
  test('call to an unknown contract', () =>
    refused((q) => {
      dep(q).to = DEAD;
    }));
  test('native value', () =>
    refused((q) => {
      dep(q).value = '1';
    }));
  test('another chain', () =>
    refused((q) => {
      dep(q).chainId = 1;
    }));
  test('approve for an unknown spender', () =>
    refused((q) => {
      app(q).data = approveData('10715531', DEAD);
    }));
  test('approve above the quoted amount', () =>
    refused((q) => {
      app(q).data = approveData('10715532');
    }));
  test('a USDC call that is not approve', () =>
    refused((q) => {
      app(q).data = '0xaaaa';
    }));
  test('asks far more than the invoice', () =>
    refused((q) => {
      q.details.currencyIn.amount = '20000000';
    }));
  test('checkEndpoint cannot leave the Relay host', () => {
    expect(isRelayPath('/intents/status/v3?requestId=0x1')).toBe(true);
    for (const bad of [
      'https://evil.test/x',
      '//evil.test/x',
      '/\\evil.test',
      '@evil.test/x',
      '.evil.test/x',
    ])
      expect(isRelayPath(bad)).toBe(false);
  });
});

describe('recorded Elysium quotes (USDC -> BSC USDT, 20 USDT out)', () => {
  const dest = ['20000000000000000000', 18] as const;
  const FLAT = RelayQuoteResponse.parse(v3Fixture);
  const NESTED = RelayQuoteResponse.parse(v2Fixture);
  const request = {
    user: '0x000000000000000000000000000000000000dEaD',
    recipient: '0x1111111111111111111111111111111111111111',
    originChainId: APP_CHAIN_ID,
    originCurrency: USDC,
    destinationChainId: 56,
    destinationCurrency: '0x55d398326f99059ff775485246999027b3197955',
    amount: dest[0],
  };
  afterEach(() => {
    cardSettings.relayApiKey = '';
  });

  test('both response shapes parse to approve + deposit on the app chain, and pass the safety check', () => {
    for (const q of [FLAT, NESTED]) {
      expect(q.steps.map((st) => st.id)).toEqual(['approve', 'deposit']);
      expect(q.steps.every((st) => st.items[0]?.data.chainId === APP_CHAIN_ID)).toBe(true);
      expect(q.steps[1]?.items[0]?.data.to.toLowerCase()).toBe(DEPOSITORY);
      expect(q.steps[1]?.items[0]?.check?.endpoint).toStartWith('/intents/status/v3?requestId=');
      expect(() => assertQuoteIsSafe(q, ...dest)).not.toThrow();
    }
  });

  test('refusals hold on a recorded quote', () => {
    const mutated = (fn: (q: RelayQuote) => void) => {
      const q = RelayQuoteResponse.parse(structuredClone(v3Fixture));
      fn(q);
      return q;
    };
    const data = (q: RelayQuote, i: number) =>
      q.steps[i]?.items[0]?.data as { to: string; value: string; chainId: number };
    expect(() =>
      assertQuoteIsSafe(
        mutated((q) => (data(q, 1).chainId = 1)),
        ...dest,
      ),
    ).toThrow('invalid quote');
    expect(() =>
      assertQuoteIsSafe(
        mutated((q) => (data(q, 1).value = '1')),
        ...dest,
      ),
    ).toThrow('invalid quote');
    expect(() =>
      assertQuoteIsSafe(
        mutated((q) => (data(q, 1).to = '0x000000000000000000000000000000000000dEaD')),
        ...dest,
      ),
    ).toThrow('invalid quote');
  });

  test('without an API key the quote goes to /quote/v2; with one, /quote/v3 comes first', async () => {
    relayReply = (path) => ({ status: 200, body: path === '/quote/v3' ? v3Fixture : v2Fixture });
    expect((await quote(request)).endpoint).toBe('v2');
    cardSettings.relayApiKey = 'k';
    const out = await quote(request);
    expect(out.endpoint).toBe('v3');
    expect(relayCalls.map((c) => c.path)).toEqual(['/quote/v2', '/quote/v3']);
    expect(out.quote.steps).toHaveLength(2);
  });

  test('a rejected key (401) falls back to the deprecated endpoint', async () => {
    cardSettings.relayApiKey = 'bad';
    relayReply = (path) =>
      path === '/quote/v3'
        ? { status: 401, body: { errorCode: 'UNAUTHORIZED_QUOTE' } }
        : { status: 200, body: v2Fixture };
    expect((await quote(request)).endpoint).toBe('v2');
  });

  test('refundTo defaults to the user and can be set; txs and topupGas are sent only when asked for', async () => {
    await quote(request);
    expect(relayCalls[0]?.body).toMatchObject({ refundTo: request.user, tradeType: 'EXACT_OUTPUT' });
    for (const k of ['txs', 'topupGas', 'txsGasLimit']) expect(relayCalls[0]?.body).not.toHaveProperty(k);
    relayCalls = [];
    const calls = [{ to: '0x2222222222222222222222222222222222222222', data: '0xabcd', value: '0' }];
    await quote({
      ...request,
      refundTo: '0x3333333333333333333333333333333333333333',
      txs: calls,
      txsGasLimit: 500_000,
      topupGas: true,
      topupGasAmount: '1000000',
    });
    expect(relayCalls[0]?.body).toMatchObject({
      refundTo: '0x3333333333333333333333333333333333333333',
      txs: calls,
      txsGasLimit: 500_000,
      topupGas: true,
      topupGasAmount: '1000000',
    });
  });

  test('card fees are USD in minus USD out', async () => {
    relayReply = () => ({ status: 200, body: v3Fixture });
    const { u, opId } = await waitingIssue();
    const res = await u.call('POST', `/v1/app/card-operations/${opId}/relay-quote`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { feesUsd: string }).feesUsd).toBe('0.079352');
  });
});

describe('request tracking', () => {
  const id = `0x${'cd'.repeat(32)}`;
  const reply = (body: unknown, status = 200) => {
    const prev = relayDeps.fetch;
    relayDeps.fetch = (async () => Response.json(body, { status })) as typeof relayDeps.fetch;
    return () => {
      relayDeps.fetch = prev;
    };
  };

  test('a multi-chain success carries both sides transaction hashes', async () => {
    const restore = reply({
      status: 'success',
      inTxHashes: ['0xin'],
      txHashes: ['0xout'],
      originChainId: 99901,
      destinationChainId: 8453,
    });
    expect(await trackRequest(id)).toEqual({
      state: 'success',
      final: true,
      inTxHashes: ['0xin'],
      txHashes: ['0xout'],
      originChainId: 99901,
      destinationChainId: 8453,
      failReason: undefined,
      refundFailReason: undefined,
    });
    restore();
  });

  test('waiting, pending and failure are not final; refund is; failure with refundFailReason is', async () => {
    for (const [status, final] of [
      ['waiting', false],
      ['pending', false],
      ['failure', false],
      ['refund', true],
    ] as const) {
      const restore = reply({ status });
      expect(await trackRequest(id)).toMatchObject({ state: status, final });
      restore();
    }
    const restore = reply({
      status: 'failure',
      failReason: 'EXECUTION_REVERTED',
      refundFailReason: 'AMOUNT_TOO_LOW_TO_REFUND',
    });
    expect(await trackRequest(id)).toMatchObject({
      state: 'failure',
      final: true,
      failReason: 'EXECUTION_REVERTED',
    });
    restore();
  });

  test('unknown ids, 404s and outages', async () => {
    await expect(trackRequest('0x1')).rejects.toMatchObject({ code: 'VALIDATION' });
    let restore = reply({}, 404);
    expect(await trackRequest(id)).toMatchObject({ state: 'waiting', final: false });
    restore();
    restore = reply({ status: 'brand-new' });
    expect((await trackRequest(id)).state).toBe('unknown');
    restore();
    restore = reply({}, 503);
    await expect(trackRequest(id)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    restore();
    restore = reply({ status: 'refund' });
    expect(await relayStatus(id)).toBe('refund');
    restore();
  });
});
