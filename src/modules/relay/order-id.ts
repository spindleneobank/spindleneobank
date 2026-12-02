import { hashStruct } from 'viem';
import { z } from 'zod';

/**
 * Relay's canonical order (`protocol.v2.orderData` in a quote). Its EIP-712 struct hash is the order id that the
 * user's deposit carries, so checking the order data and recomputing the id proves what the deposit pays for:
 * inputs, refunds, the output payment and the destination calls. Types from `@relay-protocol/settlement-sdk`
 * (`ORDER_EIP712_TYPES`, `getOrderId`), for EVM chains only (addresses as their 20 raw bytes).
 */
export const ORDER_TYPES = {
  Order: [
    { name: 'version', type: 'string' },
    { name: 'solverChainId', type: 'string' },
    { name: 'solver', type: 'address' },
    { name: 'salt', type: 'uint256' },
    { name: 'inputs', type: 'Input[]' },
    { name: 'output', type: 'Output' },
    { name: 'fees', type: 'Fee[]' },
  ],
  Input: [
    { name: 'payment', type: 'InputPayment' },
    { name: 'refunds', type: 'InputRefund[]' },
  ],
  InputPayment: [
    { name: 'chainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
    { name: 'weight', type: 'uint256' },
  ],
  InputRefund: [
    { name: 'chainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'deadline', type: 'uint32' },
    { name: 'extraData', type: 'bytes' },
  ],
  Output: [
    { name: 'chainId', type: 'string' },
    { name: 'payments', type: 'OutputPayment[]' },
    { name: 'deadline', type: 'uint32' },
    { name: 'calls', type: 'bytes[]' },
    { name: 'extraData', type: 'bytes' },
  ],
  OutputPayment: [
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'expectedAmount', type: 'uint256' },
  ],
  Fee: [
    { name: 'recipientChainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currencyChainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
  ],
} as const;

const Addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const Bytes = z.string().regex(/^0x([0-9a-fA-F]{2})*$/);
const Uint = z.union([z.string().regex(/^(\d+|0x[0-9a-fA-F]+)$/), z.number().int().nonnegative()]);

export const OrderData = z.object({
  version: z.string(),
  solverChainId: z.string(),
  solver: Addr,
  salt: Uint,
  inputs: z.array(
    z.object({
      payment: z.object({ chainId: z.string(), currency: Addr, amount: Uint, weight: Uint }),
      refunds: z.array(
        z.object({
          chainId: z.string(),
          recipient: Addr,
          currency: Addr,
          minimumAmount: Uint,
          deadline: z.number().int(),
          extraData: Bytes,
        }),
      ),
    }),
  ),
  output: z.object({
    chainId: z.string(),
    payments: z.array(
      z.object({ recipient: Addr, currency: Addr, minimumAmount: Uint, expectedAmount: Uint }),
    ),
    deadline: z.number().int(),
    calls: z.array(Bytes),
    extraData: Bytes,
  }),
  fees: z.array(
    z.object({
      recipientChainId: z.string(),
      recipient: Addr,
      currencyChainId: z.string(),
      currency: Addr,
      amount: Uint,
    }),
  ),
});
export type OrderData = z.infer<typeof OrderData>;

export const ProtocolV2 = z.object({
  orderId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  orderData: OrderData,
});

/** The order id of EVM-only order data. */
export function orderIdOf(order: OrderData): `0x${string}` {
  return hashStruct({
    types: ORDER_TYPES,
    primaryType: 'Order',
    data: order as never,
  });
}

/** `protocol.v2` of a quote when present and its order id matches its order data; otherwise null. */
export function verifiedOrder(quote: { protocol?: unknown }): z.infer<typeof ProtocolV2> | null {
  const v2 = (quote.protocol as { v2?: unknown } | undefined)?.v2;
  const parsed = ProtocolV2.safeParse(v2);
  if (!parsed.success) return null;
  try {
    return orderIdOf(parsed.data.orderData).toLowerCase() === parsed.data.orderId.toLowerCase()
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}
