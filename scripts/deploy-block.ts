/**
 * Sets `deployBlock` in a deployment manifest from the broadcast receipts.
 *
 * Elysium is an Arbitrum Orbit chain: `block.number` inside the deploy script is the parent-chain block, not the
 * chain's own block that the indexer scans. The receipts carry the real block, so run this right after the mainnet
 * broadcast and before copying `deployBlock` into DEPLOY_BLOCK:
 *
 *   bun run scripts/deploy-block.ts [--chain 99901] [--fork]
 *
 * A redeploy that reused contracts (`REGISTRY=<address>`, listed under `reused`) has no receipts for them. The
 * carried-over `deployBlock` (the reused registry's, already a real chain block) is then kept when it is lower, so
 * DEPLOY_BLOCK still covers every node registration. The script also prints the first block of the new contracts:
 * rewind a running indexer's cursor to just before it when switching the backend to them.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_CHAIN_ID } from '../src/shared/chain';

type Receipt = { contractAddress?: string | null; blockNumber: string };
type Manifest = { deployBlock: number; addresses: Record<string, string>; reused?: string[] };

const ZERO = '0x0000000000000000000000000000000000000000';
const DEPLOYED = ['registry', 'staking', 'claims', 'vault'] as const;

const hasReused = (manifest: Manifest) => (manifest.reused?.length ?? 0) > 0;

/** The lowest receipt block among the contracts this broadcast deployed (reused ones are skipped). Throws if one has no receipt. */
export function newContractsBlock(manifest: Manifest, receipts: Receipt[]): number {
  const byAddress = new Map<string, number>();
  for (const r of receipts) {
    if (r.contractAddress) byAddress.set(r.contractAddress.toLowerCase(), Number(BigInt(r.blockNumber)));
  }
  const reused = new Set(manifest.reused ?? []);
  const blocks: number[] = [];
  for (const key of DEPLOYED) {
    const address = manifest.addresses[key]?.toLowerCase();
    if (!address || address === ZERO || reused.has(key)) continue;
    const block = byAddress.get(address);
    if (block === undefined) throw new Error(`${key} ${address} has no receipt in the broadcast file`);
    blocks.push(block);
  }
  if (blocks.length === 0) throw new Error('the manifest names no deployed contract');
  return Math.min(...blocks);
}

/**
 * The manifest's deployBlock: the lowest receipt block, or the carried-over block of reused contracts when that is
 * lower. Without reused contracts the manifest's own value is ignored (inside the script it is the parent-chain block).
 */
export function deployBlockFromReceipts(manifest: Manifest, receipts: Receipt[]): number {
  const fresh = newContractsBlock(manifest, receipts);
  return hasReused(manifest) ? Math.min(fresh, manifest.deployBlock) : fresh;
}

function main(): void {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--chain');
  const chain = i >= 0 ? argv[i + 1] : String(APP_CHAIN_ID);
  const fork = argv.includes('--fork');
  const root = new URL('../contracts/', import.meta.url).pathname;
  const manifestPath = join(root, 'deployments', `${chain}${fork ? '-fork' : ''}.json`);
  const broadcastPath = join(root, 'broadcast', 'Deploy.s.sol', String(chain), 'run-latest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  const { receipts } = JSON.parse(readFileSync(broadcastPath, 'utf8')) as { receipts: Receipt[] };
  const block = deployBlockFromReceipts(manifest, receipts);
  if (hasReused(manifest)) {
    const fresh = newContractsBlock(manifest, receipts);
    console.log(
      `reused ${manifest.reused?.join(', ')}: new contracts from block ${fresh}; rewind a running indexer's` +
        ` cursor to ${fresh - 1} when switching it to them`,
    );
  }
  if (manifest.deployBlock === block) {
    console.log(`deployBlock already ${block}`);
    return;
  }
  console.log(`deployBlock ${manifest.deployBlock} -> ${block} (${manifestPath})`);
  manifest.deployBlock = block;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
