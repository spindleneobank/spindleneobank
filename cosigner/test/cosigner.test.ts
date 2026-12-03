import { describe, expect, test } from 'bun:test';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { type Address, type Hex, hashTypedData, recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { httpApi, type SpindleApi } from '../src/api';
import { isRateLimited, rpcChain } from '../src/chain';
import { type Leaf, leafHash, merkleRoot } from '../src/merkle';
import { depsFromEnv, type RunDeps, type RunResult, runOnce } from '../src/run';
import {
  type ChainReader,
  type OnchainRoot,
  type PendingApproval,
  parsePending,
  parseTreeDump,
  rootApprovalTypedData,
} from '../src/verify';

const KEY = generatePrivateKey();
const ME = privateKeyToAccount(KEY);
const CHAIN_ID = 99901;
const CLAIMS = '0x10677d0ba46ade1b9623a29b291e55555fb1c908' as Address;
const addr = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
const A = addr();
const B = addr();
const C = addr();
const ATTACKER = addr();
const USDC = 1_000_000n; // micros per USDC
const S = 3600n;

const PREV: Leaf[] = [
  { owner: A, cumulative: 700n },
  { owner: B, cumulative: 300n },
];
const NEXT: Leaf[] = [
  { owner: A, cumulative: 900n },
  { owner: B, cumulative: 300n },
  { owner: C, cumulative: 50n },
];
const total = (l: Leaf[]) => l.reduce((a, x) => a + x.cumulative, 0n);

/** An epoch built from `leaves` (root and total computed honestly unless overridden). */
function pending(leaves: Leaf[], over: Partial<PendingApproval> = {}): PendingApproval {
  return {
    chainId: CHAIN_ID,
    claims: CLAIMS,
    epoch: 101n,
    root: merkleRoot(leaves),
    totalEarned: total(leaves),
    previousEpoch: 100n,
    leaves,
    ...over,
  };
}

type ChainState = {
  chainId: number;
  cosigner: Address;
  lastEpoch: bigint;
  maxPostedEpoch: bigint;
  epochSeconds: bigint;
  timestamp: bigint;
  roots: Map<bigint, OnchainRoot>;
  cap: bigint;
  pool: bigint;
  claimed: bigint;
  /** Overrides the contract's EIP-712 digest. */
  digest?: Hex;
};

function honestChain(over: Partial<ChainState> = {}): ChainState {
  return {
    chainId: CHAIN_ID,
    cosigner: ME.address,
    lastEpoch: 100n,
    maxPostedEpoch: 100n,
    epochSeconds: S,
    timestamp: 102n * S + 60n,
    roots: new Map([
      [100n, { root: merkleRoot(PREV), totalEarned: total(PREV), postedAt: 1n, vetoed: false }],
    ]),
    cap: 5_000n * USDC,
    pool: 10_000n * USDC,
    claimed: 0n,
    ...over,
  };
}

function mockChain(s: ChainState): ChainReader {
  return {
    chainId: async () => s.chainId,
    cosigner: async () => s.cosigner,
    lastEpoch: async () => s.lastEpoch,
    maxPostedEpoch: async () => s.maxPostedEpoch,
    epochSeconds: async () => s.epochSeconds,
    blockTimestamp: async () => s.timestamp,
    root: async (e) =>
      s.roots.get(e) ?? { root: `0x${'0'.repeat(64)}`, totalEarned: 0n, postedAt: 0n, vetoed: false },
    maxEpochIncrease: async () => s.cap,
    poolBalance: async () => s.pool,
    totalClaimed: async () => s.claimed,
    // what the contract computes: the same EIP-712 hash over its own address and chain id
    rootApprovalDigest: async (epoch, root, totalEarned) =>
      s.digest ?? hashTypedData(rootApprovalTypedData(CLAIMS, s.chainId, { epoch, root, totalEarned })),
  };
}

function mockApi(p: PendingApproval | null, trees: Map<bigint, Leaf[]> = new Map([[100n, PREV]])) {
  const submitted: { epoch: bigint; signature: Hex }[] = [];
  const api: SpindleApi = {
    pending: async () => p,
    treeLeaves: async (e) => {
      const t = trees.get(e);
      if (!t) throw new Error(`tree of epoch ${e} answered 404`);
      return t;
    },
    submit: async (epoch, signature) => {
      submitted.push({ epoch, signature });
    },
  };
  return { api, submitted };
}

async function run(p: PendingApproval | null, chain = honestChain(), trees?: Map<bigint, Leaf[]>) {
  const { api, submitted } = mockApi(p, trees);
  const logs: string[] = [];
  const alerts: string[] = [];
  const deps: RunDeps = {
    account: ME,
    config: { chainId: CHAIN_ID, claims: CLAIMS },
    chain: mockChain(chain),
    api,
    log: (level, msg, fields) => logs.push(JSON.stringify({ level, msg, ...fields })),
    alert: async (text) => {
      alerts.push(text);
    },
  };
  const result = await runOnce(deps);
  // the key never shows up anywhere
  for (const line of [...logs, ...alerts])
    expect(line.toLowerCase()).not.toContain(KEY.slice(2).toLowerCase());
  return { result, submitted, logs, alerts };
}

const expectRejected = (r: { result: RunResult; submitted: unknown[]; alerts: string[] }, reason: string) => {
  expect(r.result.kind).toBe('reject');
  expect((r.result as { reason: string }).reason).toContain(reason);
  expect(r.submitted).toHaveLength(0);
  expect(r.alerts).toHaveLength(1);
};

describe('honest epoch', () => {
  test('is signed with the EIP-712 RootApproval and uploaded', async () => {
    const p = pending(NEXT);
    const r = await run(p);
    expect(r.result).toEqual({ kind: 'signed', epoch: '101', root: p.root, totalEarned: '1250' });
    expect(r.submitted).toHaveLength(1);
    const { epoch, signature } = r.submitted[0] as { epoch: bigint; signature: Hex };
    expect(epoch).toBe(101n);
    const signer = await recoverTypedDataAddress({
      ...rootApprovalTypedData(CLAIMS, CHAIN_ID, { epoch: 101n, root: p.root, totalEarned: 1250n }),
      signature,
    });
    expect(signer).toBe(ME.address);
    expect(r.alerts).toHaveLength(0);
  });

  test('first epoch on a fresh Claims (no previous root) is checked against cap and solvency only', async () => {
    const r = await run(pending(NEXT), honestChain({ lastEpoch: 0n, maxPostedEpoch: 0n, roots: new Map() }));
    expect(r.result.kind).toBe('signed');
  });

  test('nothing pending -> idle, nothing signed', async () => {
    const r = await run(null);
    expect(r.result).toEqual({ kind: 'idle' });
    expect(r.submitted).toHaveLength(0);
  });
});

describe('refused roots', () => {
  test('M-1(a): one leaf paying 100,000 USDC while totalEarned reports no increase', async () => {
    const leaves = [...PREV, { owner: ATTACKER, cumulative: 100_000n * USDC }];
    expectRejected(await run(pending(leaves, { totalEarned: total(PREV) })), 'do not add up');
  });

  test('M-1(a) variant: honest leaves served, attacker root signed for', async () => {
    const evil = merkleRoot([...PREV, { owner: ATTACKER, cumulative: 100_000n * USDC }]);
    expectRejected(await run(pending(NEXT, { root: evil })), 'do not hash to the root');
  });

  test('sum mismatch', async () => {
    expectRejected(await run(pending(NEXT, { totalEarned: total(NEXT) + 1n })), 'do not add up');
  });

  test('decreasing cumulative', async () => {
    const leaves = [
      { owner: A, cumulative: 600n },
      { owner: B, cumulative: 1_000n },
    ];
    expectRejected(await run(pending(leaves)), 'cumulative decreased');
  });

  test('dropped owner', async () => {
    const leaves = [{ owner: A, cumulative: 2_000n }];
    expectRejected(await run(pending(leaves)), 'missing');
  });

  test('duplicate owner', async () => {
    const leaves = [...NEXT, { owner: C, cumulative: 1n }];
    expectRejected(await run(pending(leaves)), 'twice');
  });

  test('root mismatch', async () => {
    expectRejected(await run(pending(NEXT, { root: `0x${'ab'.repeat(32)}` })), 'do not hash to the root');
  });

  test('history mismatch: API serves previous leaves that are not the on-chain root', async () => {
    // a lowered history would let the next root take A's 700 away
    const fakePrev: Leaf[] = [
      { owner: A, cumulative: 1n },
      { owner: B, cumulative: 300n },
    ];
    const leaves = [
      { owner: A, cumulative: 1n },
      { owner: B, cumulative: 300n },
      { owner: ATTACKER, cumulative: 699n },
    ];
    const r = await run(pending(leaves), honestChain(), new Map([[100n, fakePrev]]));
    expectRejected(r, 'do not match the on-chain root');
  });

  test('history total mismatch: previous leaves do not add up to the on-chain totalEarned', async () => {
    const chain = honestChain();
    chain.roots.set(100n, { root: merkleRoot(PREV), totalEarned: 1n, postedAt: 1n, vetoed: false });
    expectRejected(await run(pending(NEXT), chain), 'on-chain totalEarned');
  });

  test('over the per-epoch cap', async () => {
    expectRejected(await run(pending(NEXT), honestChain({ cap: 100n })), 'maxEpochIncrease');
  });

  test('wrong chain (API), wrong chain (RPC), wrong Claims address', async () => {
    expectRejected(await run(pending(NEXT, { chainId: 1 })), 'API chain id');
    expectRejected(await run(pending(NEXT), honestChain({ chainId: 1 })), 'RPC chain id');
    expectRejected(await run(pending(NEXT, { claims: addr() })), 'Claims address');
  });

  test('cosigner address mismatch', async () => {
    expectRejected(await run(pending(NEXT), honestChain({ cosigner: addr() })), 'cosigner()');
  });

  test('epoch not above the posted epochs, or not started', async () => {
    expectRejected(await run(pending(NEXT, { epoch: 100n })), 'not above');
    expectRejected(await run(pending(NEXT), honestChain({ maxPostedEpoch: 101n })), 'not above');
    expectRejected(await run(pending(NEXT, { epoch: 103n })), 'not started');
  });

  test('contract digest differs from the local EIP-712 hash', async () => {
    expectRejected(
      await run(pending(NEXT), honestChain({ digest: `0x${'11'.repeat(32)}` })),
      'rootApprovalDigest',
    );
  });

  test('pool short of totalEarned: waits (no signature, no alert)', async () => {
    const r = await run(pending(NEXT), honestChain({ pool: 100n, claimed: 1_000n }));
    expect(r.result.kind).toBe('wait');
    expect(r.submitted).toHaveLength(0);
    expect(r.alerts).toHaveLength(0);
    // totalClaimed counts towards solvency: 250 in the pool + 1000 claimed covers 1250
    expect((await run(pending(NEXT), honestChain({ pool: 250n, claimed: 1_000n }))).result.kind).toBe(
      'signed',
    );
  });

  test('an API or RPC failure is an error, never a signature', async () => {
    const r = await run(pending(NEXT), honestChain(), new Map());
    expect(r.result.kind).toBe('error');
    expect(r.submitted).toHaveLength(0);
  });
});

describe('merkle', () => {
  test('root and leaf hash match the OpenZeppelin StandardMerkleTree the backend builds', () => {
    for (const n of [1, 2, 3, 4, 5, 7, 8, 13, 32, 33]) {
      const leaves = Array.from({ length: n }, (_, i) => ({
        owner: addr(),
        cumulative: BigInt(i * 1_000 + 1),
      }));
      const oz = StandardMerkleTree.of(
        leaves.map((l) => [l.owner, l.cumulative.toString()]),
        ['address', 'uint256'],
      );
      expect(merkleRoot(leaves)).toBe(oz.root as Hex);
      expect(merkleRoot([...leaves].reverse())).toBe(oz.root as Hex);
      const first = leaves[0] as Leaf;
      expect(leafHash(first.owner, first.cumulative)).toBe(
        oz.leafHash([first.owner, first.cumulative.toString()]) as Hex,
      );
    }
  });

  test('parses the tree dump the API serves', () => {
    const oz = StandardMerkleTree.of(
      PREV.map((l) => [l.owner, l.cumulative.toString()]),
      ['address', 'uint256'],
    );
    const leaves = parseTreeDump(JSON.parse(JSON.stringify(oz.dump())));
    expect(merkleRoot(leaves)).toBe(merkleRoot(PREV));
    expect(() => parseTreeDump({ ...oz.dump(), leafEncoding: ['address', 'uint128'] })).toThrow();
  });
});

describe('API parsing and transport', () => {
  const body = {
    chainId: CHAIN_ID,
    claims: CLAIMS,
    epoch: 101,
    root: merkleRoot(NEXT),
    totalEarned: '1250',
    previousEpoch: 100,
    leaves: NEXT.map((l) => ({ owner: l.owner, cumulative: l.cumulative.toString() })),
  };

  test('parsePending accepts the backend shape and rejects malformed values', () => {
    expect(parsePending(body)).toEqual(pending(NEXT));
    expect(() => parsePending({ ...body, totalEarned: '-1' })).toThrow();
    expect(() => parsePending({ ...body, totalEarned: 1.5 })).toThrow();
    expect(() => parsePending({ ...body, root: '0x12' })).toThrow();
    expect(() => parsePending({ ...body, leaves: [{ owner: 'nope', cumulative: '1' }] })).toThrow();
    expect(() => parsePending({ ...body, epoch: (2n ** 64n).toString() })).toThrow();
  });

  test('httpApi: 404 means nothing pending; the signature is POSTed as JSON', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let pendingStatus = 404;
    const api = httpApi('https://api.test/', async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/pending-approval'))
        return pendingStatus === 404 ? new Response('{}', { status: 404 }) : Response.json(body);
      if (url.endsWith('/cosignature')) return Response.json({ epoch: 101, stored: true });
      return new Response('', { status: 500 });
    });
    expect(await api.pending()).toBeNull();
    pendingStatus = 200;
    expect(await api.pending()).toEqual(pending(NEXT));
    await api.submit(101n, '0xabcd');
    const post = calls.at(-1);
    expect(post?.url).toBe('https://api.test/v1/epochs/101/cosignature');
    expect(post?.init?.method).toBe('POST');
    expect(JSON.parse(String(post?.init?.body))).toEqual({ signature: '0xabcd' });
  });

  test('settings errors never echo the key', () => {
    const env = {
      COSIGNER_PRIVATE_KEY: `${KEY}ff`,
      API_URL: 'https://api.test',
      RPC_URL: 'https://rpc.test',
      CLAIMS_ADDRESS: CLAIMS,
      CHAIN_ID: String(CHAIN_ID),
    };
    expect(() => depsFromEnv(env)).toThrow(/COSIGNER_PRIVATE_KEY/);
    try {
      depsFromEnv(env);
    } catch (err) {
      expect(String(err)).not.toContain(KEY.slice(2));
    }
    expect(() => depsFromEnv({ ...env, COSIGNER_PRIVATE_KEY: KEY, CHAIN_ID: '' })).toThrow(/CHAIN_ID/);
    expect(depsFromEnv({ ...env, COSIGNER_PRIVATE_KEY: KEY }).account.address).toBe(ME.address);
  });
});

describe('rpcChain on a rate-limited public RPC', () => {
  test('reads go out one at a time and a 429 is retried instead of failing the run', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let served = 0;
    let limited = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const { id, method } = (await req.json()) as { id: number; method: string };
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(5);
        inFlight--;
        // every third request is refused the way Conduit does it
        if (++served % 3 === 0) {
          limited++;
          const error = { code: -32017, message: 'Rate Limit Exceeded.' };
          return Response.json({ jsonrpc: '2.0', id, error }, { status: 429 });
        }
        const result =
          method === 'eth_chainId'
            ? `0x${CHAIN_ID.toString(16)}`
            : method === 'eth_getBlockByNumber'
              ? { number: '0x10', timestamp: '0x5', hash: `0x${'1'.repeat(64)}`, transactions: [] }
              : `0x${'0'.repeat(63)}7`;
        return Response.json({ jsonrpc: '2.0', id, result });
      },
    });
    try {
      const chain = rpcChain(`http://127.0.0.1:${server.port}`, CLAIMS, { attempts: 4, delayMs: 1 });
      const [cid, cap, claimed, last, epochSeconds] = await Promise.all([
        chain.chainId(),
        chain.maxEpochIncrease(),
        chain.totalClaimed(),
        chain.lastEpoch(),
        chain.epochSeconds(),
      ]);
      expect(cid).toBe(CHAIN_ID);
      expect([cap, claimed, last, epochSeconds]).toEqual([7n, 7n, 7n, 7n]);
      expect(limited).toBeGreaterThan(0);
      expect(maxInFlight).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test('only rate limits are retried', async () => {
    expect(isRateLimited({ code: -32017, message: 'x' })).toBe(true);
    expect(isRateLimited(new Error('wrapped', { cause: { status: 429 } }))).toBe(true);
    expect(isRateLimited(new Error('execution reverted'))).toBe(false);
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const { id } = (await req.json()) as { id: number };
        calls++;
        return Response.json({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } });
      },
    });
    try {
      await expect(
        rpcChain(`http://127.0.0.1:${server.port}`, CLAIMS, { attempts: 4, delayMs: 1 }).chainId(),
      ).rejects.toThrow();
      expect(calls).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});
