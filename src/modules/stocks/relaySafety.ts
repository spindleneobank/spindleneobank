import { erc20Abi } from '@spindle/shared/abi';
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  parseAbi,
  parseAbiParameters,
} from 'viem';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import type { DestinationCall, RelayQuote } from '../relay/client';
import { verifiedOrder } from '../relay/order-id';

/** Relay's depository entry point for ERC-20 deposits (`depositErc20(depositor, token, amount, id)`). */
export const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

/** One side of a stock trade's Relay request. */
type Side = { chainId: number; slug: string; token: string };

export type ExpectedRelayOrder = {
  kind: 'buy' | 'sell';
  user: string;
  origin: Side;
  destination: Side;
  /** buy: the exact quote-token amount delivered for the destination calls; sell: the exact amount sent back. */
  amount: bigint;
  /** buy: the calls we asked Relay to run on the stocks chain, in order; sell: none. */
  calls: DestinationCall[];
  topupGas: boolean;
  /** Contracts the user may approve or pay into, and that may receive the funds for the destination calls. */
  allowedTargets: readonly string[];
  /** Solver addresses an order may name (`RELAY_SOLVERS`); empty accepts any, the escape hatch for a rotation. */
  solvers?: readonly string[];
  /** Relay chain names an order's solver may settle on (`RELAY_SOLVER_CHAINS`); empty accepts any. */
  solverChains?: readonly string[];
  now?: number;
};

/** Most a buy may cost above the amount it delivers (Relay's fee), as a share and a flat amount, in 6-decimal units. */
export const BUY_OVERHEAD = { bps: 200n, flatMicros: 500_000n };
/** Largest gas top-up a buy may add, in USD micros (Relay's own default is about $2). */
export const MAX_TOPUP_USD_MICROS = 3_000_000n;
/** Most a sell's guaranteed output may fall below the amount sent, as a share and a flat amount. */
export const SELL_SHORTFALL = { bps: 300n, flatMicros: 500_000n };
/** Latest an order or refund deadline may be. Live quotes set about 7 days. */
export const MAX_DEADLINE_SEC = 14 * 24 * 3600;
/** The only order format whose hashing `order-id.ts` implements. */
export const ORDER_VERSION = 'v1';

const lc = (a: string) => a.toLowerCase();

/**
 * `extraData` on the output and on refunds. Live orders carry one word holding Relay's ERC-20 router (an allowed
 * target); empty is accepted too. Anything else is refused.
 */
function extraDataOk(raw: string, allowed: readonly string[]): boolean {
  if (raw === '0x') return true;
  if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(raw)) return false;
  return allowed.includes(`0x${raw.slice(-40).toLowerCase()}`);
}

const usdMicros = (v: unknown): bigint | null => {
  if (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v)) return null;
  const [whole, frac = ''] = v.split('.');
  return BigInt(whole as string) * 1_000_000n + BigInt(frac.slice(0, 6).padEnd(6, '0'));
};

/**
 * Relay's order data carries each destination call as three one-field tuples, `abi.encode((to), (data), (value))`
 * (settlement-sdk `encodeOrderCall`).
 */
const ORDER_CALL = parseAbiParameters('(address to), (bytes data), (uint256 value)');

export function encodeOrderCall(c: DestinationCall): `0x${string}` {
  return encodeAbiParameters(ORDER_CALL, [
    { to: c.to as `0x${string}` },
    { data: c.data as `0x${string}` },
    { value: BigInt(c.value) },
  ]);
}

export function decodeOrderCall(raw: string): DestinationCall | null {
  try {
    const [{ to }, { data }, { value }] = decodeAbiParameters(ORDER_CALL, raw as `0x${string}`);
    return { to: lc(to), data: lc(data), value: value.toString() };
  } catch {
    return null;
  }
}

/**
 * The user signs what Relay returns, and the destination calls never appear in what they sign, so a stock buy or the
 * sell leg back is only served when everything checks out:
 * - the order data hashes to the order id, and the single deposit carries that id, from the user, in the origin
 *   token, for exactly the quoted input;
 * - origin steps are only approve(origin token) to an allowed spender up to that input, and that deposit into an
 *   allowed contract; all on the origin chain, with no native value;
 * - the order pays out on the destination chain in the destination token: a buy delivers exactly `amount` to an
 *   allowed Relay contract that runs exactly our calls; a sell pays the user, with no calls;
 * - there is a refund to the user on the origin chain in the origin token, and every refund goes to the user;
 * - the order names a known solver (when `solvers` is set), app fees are empty, deadlines are near, the cost is
 *   bounded and a gas top-up only appears when asked, under a USD cap.
 * The gas top-up itself is not in the order data (only `details.currencyGasTopup` describes it), so its recipient
 * cannot be checked here; its cost is bounded by the input cap.
 */
export function assertStockOrderIsSafe(quote: RelayQuote, x: ExpectedRelayOrder): void {
  const refuse: (why: string) => never = (why) => {
    logger.error({ why, requestId: quote.requestId, kind: x.kind }, 'stock relay quote refused');
    throw new AppError(
      'UPSTREAM_UNAVAILABLE',
      'The bridge returned an invalid quote. Please try again later.',
    );
  };
  const user = lc(x.user);
  const allowed = x.allowedTargets.map(lc);
  const originToken = lc(x.origin.token);
  const destToken = lc(x.destination.token);
  const details = quote.details as RelayQuote['details'] & {
    currencyIn: { currency?: { chainId?: number; address?: string } };
    currencyOut: { currency?: { chainId?: number; address?: string }; amount: string };
    currencyGasTopup?: { amount?: string; amountUsd?: string };
  };
  const amountIn = BigInt(details.currencyIn.amount);

  // Currencies as the quote describes them.
  if (details.currencyIn.currency?.chainId !== x.origin.chainId) refuse('input on the wrong chain');
  if (lc(details.currencyIn.currency?.address ?? '') !== originToken) refuse('input in the wrong token');
  if (details.currencyOut.currency?.chainId !== x.destination.chainId) refuse('output on the wrong chain');
  if (lc(details.currencyOut.currency?.address ?? '') !== destToken) refuse('output in the wrong token');

  // The canonical order, bound to the deposit by its id.
  const v2 = verifiedOrder(quote as { protocol?: unknown });
  if (!v2) refuse('order data missing or not matching the order id');
  const order = v2.orderData;
  const orderId = lc(v2.orderId);
  const nowSec = Math.floor((x.now ?? Date.now()) / 1000);
  const deadlineOk = (d: number) => d > nowSec && d <= nowSec + MAX_DEADLINE_SEC;
  if (order.version !== ORDER_VERSION) refuse('unknown order version');
  if (x.solvers?.length && !x.solvers.map(lc).includes(lc(order.solver))) refuse('unknown solver');
  if (x.solverChains?.length && !x.solverChains.includes(order.solverChainId))
    refuse('solver on an unknown chain');
  if (order.inputs.length !== 1) refuse('more than one input');
  const input = order.inputs[0];
  if (!input) refuse('no input');
  if (input.payment.chainId !== x.origin.slug) refuse('order input on the wrong chain');
  if (lc(input.payment.currency) !== originToken) refuse('order input in the wrong token');
  if (BigInt(input.payment.amount) !== amountIn) refuse('order input differs from the quote');
  if (BigInt(input.payment.weight) <= 0n) refuse('order input without weight');
  let originRefund = false;
  for (const r of input.refunds) {
    if (lc(r.recipient) !== user) refuse('refund to someone else');
    const side =
      r.chainId === x.origin.slug ? x.origin : r.chainId === x.destination.slug ? x.destination : null;
    if (!side) refuse('refund on another chain');
    else if (lc(r.currency) !== lc(side.token)) refuse('refund in another token');
    // Live refunds carry minimumAmount 0; a minimum above what was paid in could never be honoured.
    if (BigInt(r.minimumAmount) > amountIn) refuse('refund minimum above the input');
    if (!deadlineOk(r.deadline)) refuse('refund deadline out of range');
    if (!extraDataOk(r.extraData, allowed)) refuse('refund extra data not recognised');
    if (side === x.origin) originRefund = true;
  }
  if (!originRefund) refuse('no refund to the user on the origin chain');
  if (order.fees.length) refuse('order carries fees');
  if (order.output.chainId !== x.destination.slug) refuse('order output on the wrong chain');
  if (!deadlineOk(order.output.deadline)) refuse('order deadline out of range');
  if (!extraDataOk(order.output.extraData, allowed)) refuse('order extra data not recognised');
  if (order.output.payments.length !== 1) refuse('not exactly one output payment');
  const pay = order.output.payments[0];
  if (!pay) refuse('no output payment');
  if (lc(pay.currency) !== destToken) refuse('order output in the wrong token');
  if (BigInt(pay.expectedAmount) < BigInt(pay.minimumAmount)) refuse('expected output below the minimum');

  const gasTopup = BigInt(details.currencyGasTopup?.amount ?? '0');
  if (x.kind === 'buy') {
    if (!allowed.includes(lc(pay.recipient))) refuse('output to an unknown contract');
    if (BigInt(pay.minimumAmount) < x.amount) refuse('output below the amount for the calls');
    if (BigInt(details.currencyOut.amount) !== x.amount) refuse('quoted output differs from the request');
    const calls = order.output.calls.map(decodeOrderCall);
    if (calls.length !== x.calls.length) refuse('destination calls differ from the request');
    calls.forEach((c, i) => {
      const want = x.calls[i];
      if (!c || !want || c.to !== lc(want.to) || c.data !== lc(want.data) || c.value !== want.value)
        refuse('destination calls differ from the request');
    });
    let most = x.amount + (x.amount * BUY_OVERHEAD.bps) / 10_000n + BUY_OVERHEAD.flatMicros;
    if (x.topupGas) {
      const usd = usdMicros(details.currencyGasTopup?.amountUsd);
      if (gasTopup > 0n && (usd === null || usd > MAX_TOPUP_USD_MICROS)) refuse('gas top-up above the cap');
      most += MAX_TOPUP_USD_MICROS;
    } else if (gasTopup > 0n) refuse('gas top-up nobody asked for');
    if (amountIn > most) refuse('input above the bound');
  } else {
    if (lc(pay.recipient) !== user) refuse('output to someone else');
    if (order.output.calls.length) refuse('sell carries destination calls');
    if (amountIn !== x.amount) refuse('input differs from the request');
    const least = x.amount - (x.amount * SELL_SHORTFALL.bps) / 10_000n - SELL_SHORTFALL.flatMicros;
    if (BigInt(pay.minimumAmount) < least) refuse('guaranteed output too low');
    if (gasTopup > 0n) refuse('gas top-up nobody asked for');
  }

  // What the user signs.
  let deposits = 0;
  for (const step of quote.steps) {
    for (const { data: tx } of step.items) {
      const to = lc(tx.to);
      if (tx.chainId !== x.origin.chainId) refuse('step on the wrong chain');
      if (BigInt(tx.value || '0') !== 0n) refuse('step sends native value');
      if (to === originToken) {
        const call = decode(erc20Abi, tx.data);
        if (call?.functionName !== 'approve') refuse('token call other than approve');
        const [spender, amount] = (call?.args ?? []) as readonly [string, bigint];
        if (!allowed.includes(lc(spender))) refuse('approve for an unknown spender');
        if (amount > amountIn) refuse('approve above the quoted input');
        continue;
      }
      if (!allowed.includes(to)) refuse('call to an unknown contract');
      const call = decode(depositoryAbi, tx.data);
      if (call?.functionName !== 'depositErc20') refuse('call other than the deposit');
      const [depositor, token, amount, id] = (call?.args ?? []) as readonly [string, string, bigint, string];
      if (lc(depositor) !== user) refuse('deposit for someone else');
      if (lc(token) !== originToken) refuse('deposit in the wrong token');
      if (amount !== amountIn) refuse('deposit amount differs from the quote');
      if (lc(id) !== orderId) refuse('deposit for another order');
      deposits++;
    }
  }
  if (deposits !== 1) refuse('not exactly one deposit');
}

function decode<A extends typeof erc20Abi | typeof depositoryAbi>(abi: A, data: string) {
  try {
    return decodeFunctionData({ abi, data: data as `0x${string}` }) as {
      functionName: string;
      args?: readonly unknown[];
    };
  } catch {
    return null;
  }
}
