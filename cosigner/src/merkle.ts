/**
 * SpindleClaims Merkle tree, recomputed without trusting anything the API sends besides the leaf values.
 * Leaf = keccak256(bytes.concat(keccak256(abi.encode(owner, cumulative)))), as SpindleClaims.claim checks it.
 * Tree = OpenZeppelin StandardMerkleTree (what the backend builds): leaf hashes sorted ascending, laid out as a
 * complete binary tree in an array (leaves at the end, in reverse order), each node = keccak256(sorted pair).
 */
import { type Address, concat, encodeAbiParameters, type Hex, keccak256 } from 'viem';

export interface Leaf {
  owner: Address;
  cumulative: bigint;
}

export function leafHash(owner: Address, cumulative: bigint): Hex {
  return keccak256(
    keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [owner, cumulative])),
  );
}

// lowercase 32-byte hex: string order is byte order
const cmp = (a: Hex, b: Hex) => (a < b ? -1 : a > b ? 1 : 0);
const nodeHash = (a: Hex, b: Hex): Hex => keccak256(cmp(a, b) <= 0 ? concat([a, b]) : concat([b, a]));

/** Root of the tree of `leaves` (order does not matter). Throws on an empty set. */
export function merkleRoot(leaves: readonly Leaf[]): Hex {
  if (leaves.length === 0) throw new Error('empty tree');
  const hashes = leaves.map((l) => leafHash(l.owner, l.cumulative).toLowerCase() as Hex).sort(cmp);
  const tree: Hex[] = new Array(2 * hashes.length - 1);
  for (const [i, h] of hashes.entries()) tree[tree.length - 1 - i] = h;
  for (let i = tree.length - 1 - hashes.length; i >= 0; i--)
    tree[i] = nodeHash(tree[2 * i + 1] as Hex, tree[2 * i + 2] as Hex);
  return tree[0] as Hex;
}
