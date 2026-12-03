/**
 * The cosigner's checks. Chain facts come only from the RPC; the API supplies the leaves (new epoch and the
 * previous on-chain epoch), which are only accepted when they hash to the root being approved and to the root
 * stored on chain.
 */
import { type Address, getAddress, type Hex, hashTypedData, isAddress } from 'viem';
import { type Leaf, merkleRoot } from './merkle';

export interface OnchainRoot {
  root: Hex;
  totalEarned: bigint;
  postedAt: bigint;
  vetoed: boolean;
}

/** Everything read from the chain (injectable). */
export interface ChainReader {
  chainId(): Promise<number>;
  cosigner(): Promise<Address>;
  lastEpoch(): Promise<bigint>;
  maxPostedEpoch(): Promise<bigint>;
  epochSeconds(): Promise<bigint>;
  /** Timestamp of the latest block. */
  blockTimestamp(): Promise<bigint>;
  root(epoch: bigint): Promise<OnchainRoot>;
  maxEpochIncrease(): Promise<bigint>;
  /** USDC.balanceOf(claims) */
  poolBalance(): Promise<bigint>;
  totalClaimed(): Promise<bigint>;
  rootApprovalDigest(epoch: bigint, root: Hex, totalEarned: bigint): Promise<Hex>;
}

/** What the Spindle API serves (untrusted). */
export interface PendingApproval {
  chainId: number;
  claims: Address;
  epoch: bigint;
  root: Hex;
  totalEarned: bigint;
  previousEpoch: bigint | null;
  leaves: Leaf[];
}

export interface ApiReader {
  /** null when nothing waits for a cosignature. */
  pending(): Promise<PendingApproval | null>;
  /** Leaves of a built or posted epoch (`/v1/epochs/:epoch/tree`). */
  treeLeaves(epoch: bigint): Promise<Leaf[]>;
}

export interface CosignerConfig {
  chainId: number;
  claims: Address;
  /** The cosigner's own address (from its key). */
  self: Address;
}

export type Verdict =
  | { ok: true; epoch: bigint; root: Hex; totalEarned: bigint }
  /** `wait`: a condition that clears by itself (e.g. the pool is not funded yet); `reject`: the root is wrong. */
  | { ok: false; kind: 'wait' | 'reject'; reason: string; details?: Record<string, string> };

export const ROOT_APPROVAL_TYPES = {
  RootApproval: [
    { name: 'epoch', type: 'uint64' },
    { name: 'root', type: 'bytes32' },
    { name: 'totalEarned', type: 'uint256' },
  ],
} as const;

export function rootApprovalTypedData(
  claims: Address,
  chainId: number,
  msg: { epoch: bigint; root: Hex; totalEarned: bigint },
) {
  return {
    domain: { name: 'SpindleClaims', version: '2', chainId, verifyingContract: claims },
    types: ROOT_APPROVAL_TYPES,
    primaryType: 'RootApproval' as const,
    message: msg,
  };
}

// ---------------------------------------------------------------- parsing (the API is untrusted)

const UINT256_MAX = (1n << 256n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;

function uint(v: unknown, what: string, max = UINT256_MAX): bigint {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
  if (typeof s !== 'string' || !/^\d{1,78}$/.test(s)) throw new Error(`${what} is not an unsigned integer`);
  const n = BigInt(s);
  if (n > max) throw new Error(`${what} is out of range`);
  return n;
}

function addr(v: unknown, what: string): Address {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new Error(`${what} is not an address`);
  return v.toLowerCase() as Address;
}

function bytes32(v: unknown, what: string): Hex {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${what} is not 32 bytes`);
  return v.toLowerCase() as Hex;
}

function leafList(v: unknown, what: string): Leaf[] {
  if (!Array.isArray(v)) throw new Error(`${what} is not a list`);
  return v.map((l, i) => ({
    owner: addr((l as { owner?: unknown })?.owner, `${what}[${i}].owner`),
    cumulative: uint((l as { cumulative?: unknown })?.cumulative, `${what}[${i}].cumulative`),
  }));
}

/** `GET /v1/epochs/pending-approval` body. Throws on anything malformed. */
export function parsePending(j: unknown): PendingApproval {
  const o = (j ?? {}) as Record<string, unknown>;
  const chainId = Number(uint(o.chainId, 'chainId', BigInt(Number.MAX_SAFE_INTEGER)));
  return {
    chainId,
    claims: addr(o.claims, 'claims'),
    epoch: uint(o.epoch, 'epoch', UINT64_MAX),
    root: bytes32(o.root, 'root'),
    totalEarned: uint(o.totalEarned, 'totalEarned'),
    previousEpoch: o.previousEpoch === null ? null : uint(o.previousEpoch, 'previousEpoch', UINT64_MAX),
    leaves: leafList(o.leaves, 'leaves'),
  };
}

/** OpenZeppelin StandardMerkleTree dump served by `/v1/epochs/:epoch/tree`; only the values are used. */
export function parseTreeDump(j: unknown): Leaf[] {
  const o = (j ?? {}) as Record<string, unknown>;
  if (o.format !== 'standard-v1') throw new Error('tree: unknown format');
  const enc = o.leafEncoding;
  if (!Array.isArray(enc) || enc.length !== 2 || enc[0] !== 'address' || enc[1] !== 'uint256')
    throw new Error('tree: unexpected leaf encoding');
  if (!Array.isArray(o.values)) throw new Error('tree: no values');
  return o.values.map((v, i) => {
    const pair = (v as { value?: unknown })?.value;
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error(`tree: value ${i} malformed`);
    return {
      owner: addr(pair[0], `tree value ${i} owner`),
      cumulative: uint(pair[1], `tree value ${i} amount`),
    };
  });
}

// ---------------------------------------------------------------- checks

const reject = (reason: string, details?: Record<string, string>): Verdict => ({
  ok: false,
  kind: 'reject',
  reason,
  details,
});

const sum = (leaves: readonly Leaf[]) => leaves.reduce((a, l) => a + l.cumulative, 0n);

/** Owner -> cumulative; null when an owner appears twice. */
function byOwner(leaves: readonly Leaf[]): Map<string, bigint> | null {
  const m = new Map<string, bigint>();
  for (const l of leaves) {
    const k = l.owner.toLowerCase();
    if (m.has(k)) return null;
    m.set(k, l.cumulative);
  }
  return m;
}

/**
 * Decides whether `p` may be signed. Every check must pass; the first failure is returned. Chain values are read
 * from `chain` only, never taken from the API.
 */
export async function verifyPending(
  p: PendingApproval,
  cfg: CosignerConfig,
  chain: ChainReader,
  api: ApiReader,
): Promise<Verdict> {
  const s = (n: bigint | number) => n.toString();
  const claims = cfg.claims.toLowerCase();

  // 1. the right chain, contract and cosigner
  if (p.chainId !== cfg.chainId)
    return reject('API chain id differs from config', { api: s(p.chainId), config: s(cfg.chainId) });
  const rpcChain = await chain.chainId();
  if (rpcChain !== cfg.chainId)
    return reject('RPC chain id differs from config', { rpc: s(rpcChain), config: s(cfg.chainId) });
  if (p.claims.toLowerCase() !== claims)
    return reject('API Claims address differs from config', { api: p.claims, config: claims });
  const onchainCosigner = await chain.cosigner();
  if (onchainCosigner.toLowerCase() !== cfg.self.toLowerCase())
    return reject('SpindleClaims.cosigner() is not this key', { onchain: onchainCosigner, self: cfg.self });

  // 2. the epoch can be posted now
  const [maxPosted, last, epochSeconds, now] = await Promise.all([
    chain.maxPostedEpoch(),
    chain.lastEpoch(),
    chain.epochSeconds(),
    chain.blockTimestamp(),
  ]);
  if (p.epoch <= last || p.epoch <= maxPosted)
    return reject('epoch is not above the posted epochs', {
      epoch: s(p.epoch),
      lastEpoch: s(last),
      maxPostedEpoch: s(maxPosted),
    });
  if (epochSeconds === 0n || p.epoch > now / epochSeconds)
    return reject('epoch has not started', {
      epoch: s(p.epoch),
      current: s(epochSeconds ? now / epochSeconds : 0n),
    });

  // 3. the leaves are the root, and they add up to totalEarned
  if (p.leaves.length === 0) return reject('no leaves');
  const next = byOwner(p.leaves);
  if (!next) return reject('an owner appears twice');
  const leafSum = sum(p.leaves);
  if (leafSum !== p.totalEarned)
    return reject('leaves do not add up to totalEarned', {
      leaves: s(leafSum),
      totalEarned: s(p.totalEarned),
    });
  const computed = merkleRoot(p.leaves);
  if (computed !== p.root.toLowerCase())
    return reject('leaves do not hash to the root', { computed, root: p.root });

  // 4. history: the previous on-chain root's leaves (from the API, proven against the chain) never decrease
  let prevTotal = 0n;
  if (last > 0n) {
    const prevRoot = await chain.root(last);
    const prevLeaves = await api.treeLeaves(last);
    const prev = byOwner(prevLeaves);
    if (!prev || prevLeaves.length === 0)
      return reject('previous epoch leaves are malformed', { epoch: s(last) });
    const prevComputed = merkleRoot(prevLeaves);
    if (prevComputed !== prevRoot.root.toLowerCase())
      return reject('previous epoch leaves do not match the on-chain root', {
        epoch: s(last),
        computed: prevComputed,
        onchain: prevRoot.root,
      });
    if (sum(prevLeaves) !== prevRoot.totalEarned)
      return reject('previous epoch leaves do not add up to its on-chain totalEarned', {
        epoch: s(last),
        leaves: s(sum(prevLeaves)),
        onchain: s(prevRoot.totalEarned),
      });
    for (const [owner, before] of prev) {
      const after = next.get(owner);
      if (after === undefined) return reject('an owner of the previous epoch is missing', { owner });
      if (after < before)
        return reject('a cumulative decreased', { owner, previous: s(before), next: s(after) });
    }
    prevTotal = prevRoot.totalEarned;
  }

  // 5. the contract's own bounds: per-epoch cap and solvency
  const [cap, pool, claimed] = await Promise.all([
    chain.maxEpochIncrease(),
    chain.poolBalance(),
    chain.totalClaimed(),
  ]);
  if (p.totalEarned < prevTotal)
    return reject('totalEarned below the previous root', {
      totalEarned: s(p.totalEarned),
      previous: s(prevTotal),
    });
  if (p.totalEarned - prevTotal > cap)
    return reject('increase exceeds maxEpochIncrease', {
      increase: s(p.totalEarned - prevTotal),
      cap: s(cap),
    });
  if (p.totalEarned > pool + claimed)
    return {
      ok: false,
      kind: 'wait',
      reason: 'Claims pool does not cover totalEarned yet',
      details: { totalEarned: s(p.totalEarned), pool: s(pool), totalClaimed: s(claimed) },
    };

  // 6. the contract hashes the approval exactly like this signer will
  const local = hashTypedData(
    rootApprovalTypedData(getAddress(claims), cfg.chainId, {
      epoch: p.epoch,
      root: p.root,
      totalEarned: p.totalEarned,
    }),
  );
  const onchainDigest = await chain.rootApprovalDigest(p.epoch, p.root, p.totalEarned);
  if (onchainDigest.toLowerCase() !== local.toLowerCase())
    return reject('rootApprovalDigest differs from the local EIP-712 hash', {
      onchain: onchainDigest,
      local,
    });

  return { ok: true, epoch: p.epoch, root: p.root, totalEarned: p.totalEarned };
}
