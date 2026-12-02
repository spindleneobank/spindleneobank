import { describe, expect, test } from 'bun:test';
import { STOCKS_CHAIN_ID, stocksChain } from '@spindle/shared/stocksChain';
import { type Address, createTestClient, createWalletClient, http, parseEther, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { config } from '../../config';
import { erc20Abi, peripheryAbi, stockAddresses, swapRouter02Abi } from './abi';
import { stocksForkUrl } from './fork.testkit';
import { chainQuoteDeps, quote } from './quote';
import { NVDA_ADDRESS } from './service';
import { verifyStockToken } from './verify';

// Runs against an anvil fork of the stocks chain named in STOCKS_RPC_URLS (the stocks client reads through it too):
//   anvil --fork-url https://rpc.mainnet.chain.robinhood.com --chain-id 4663 --port <port>
//   STOCKS_RPC_URLS=http://127.0.0.1:<port> bun run test:int -- src/modules/stocks
const rpcUrl = await stocksForkUrl(config.STOCKS_RPC_URLS[0]);
const healthy = rpcUrl !== null;
if (!healthy)
  console.warn(
    `[skip] ${import.meta.file}: STOCKS_RPC_URLS[0] is not an anvil fork of chain ${STOCKS_CHAIN_ID}`,
  );
const appChain = stocksChain;
const NVDA = NVDA_ADDRESS as Address;
const a = stockAddresses();

const test_ = createTestClient({
  chain: appChain,
  mode: 'anvil',
  transport: http(rpcUrl ?? undefined),
}).extend(publicActions);
const account = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const wallet = createWalletClient({ account, chain: appChain, transport: http(rpcUrl ?? undefined) });

describe.skipIf(!healthy)('stocks on a fork of the stocks chain', () => {
  test('periphery addresses have code and point at the pinned factory', async () => {
    for (const addr of [a.quoter, a.router]) {
      expect(((await test_.getCode({ address: addr })) ?? '0x').length).toBeGreaterThan(2);
      const f = await test_.readContract({ address: addr, abi: peripheryAbi, functionName: 'factory' });
      expect(f.toLowerCase()).toBe(a.factory);
    }
  });

  test('NVDA verifies against the deepest quote-token pool', async () => {
    const v = await verifyStockToken(NVDA);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.symbol).toBe('NVDA');
      expect(v.decimals).toBe(18);
      expect([100, 500, 3000, 10000]).toContain(v.poolFee);
    }
  });

  test('quote 20 quote tokens -> NVDA, approve + swap executes, NVDA balance > 0', async () => {
    const v = await verifyStockToken(NVDA);
    if (!v.ok) throw new Error(v.reason);
    const row = {
      address: NVDA,
      symbol: v.symbol,
      name: v.name,
      decimals: v.decimals,
      poolFee: v.poolFee,
      poolAddress: v.poolAddress,
      enabled: true,
    };

    // Fund the test account: native gas, 100 quote tokens moved from the (impersonated) pool.
    await test_.setBalance({ address: account.address, value: parseEther('10') });
    await test_.setBalance({ address: v.poolAddress as Address, value: parseEther('1') });
    await test_.impersonateAccount({ address: v.poolAddress as Address });
    const pool = createWalletClient({
      account: v.poolAddress as Address,
      chain: appChain,
      transport: http(rpcUrl ?? undefined),
    });
    const fundHash = await pool.writeContract({
      address: a.quoteToken,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [account.address, 100_000_000n],
    });
    await test_.waitForTransactionReceipt({ hash: fundHash });
    await test_.stopImpersonatingAccount({ address: v.poolAddress as Address });

    const q = await quote(
      chainQuoteDeps(async (t) => (t === NVDA ? row : undefined)),
      {
        token: NVDA,
        amountInMicros: '20000000',
        user: account.address,
      },
    );
    expect(BigInt(q.amountOut)).toBeGreaterThan(0n);
    expect(q.priceImpactBps).toBeLessThan(200);
    expect(q.warnImpact).toBe(false);
    expect(q.approve).toBeDefined();

    const before = await test_.readContract({
      address: NVDA,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account.address],
    });
    const approveHash = await wallet.writeContract({
      address: a.quoteToken,
      abi: erc20Abi,
      functionName: 'approve',
      args: [q.approve?.args[0] as Address, BigInt(q.approve?.args[1] as string)],
    });
    await test_.waitForTransactionReceipt({ hash: approveHash });

    const swapHash = await wallet.writeContract({
      address: q.swap.to as Address,
      abi: swapRouter02Abi,
      functionName: 'multicall',
      args: [BigInt(q.swap.args[0] as string), q.swap.args[1] as `0x${string}`[]],
    });
    const receipt = await test_.waitForTransactionReceipt({ hash: swapHash });
    expect(receipt.status).toBe('success');

    const after = await test_.readContract({
      address: NVDA,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account.address],
    });
    expect(after - before).toBeGreaterThanOrEqual(BigInt(q.minOut));
    expect(after).toBeGreaterThan(0n);
  }, 60_000);

  test('a non-curated address (the quote token itself) is never quoted', async () => {
    const err = await quote(
      chainQuoteDeps(async () => undefined),
      {
        token: a.quoteToken,
        amountInMicros: '1000000',
        user: account.address,
      },
    ).catch((e) => e);
    expect(err.status).toBe(400);
  });
});
