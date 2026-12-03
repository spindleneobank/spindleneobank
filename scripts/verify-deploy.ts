/**
 * Post-deploy check: does the chain hold what this commit builds, configured the way the manifest says? Compares
 * runtime bytecode against `contracts/out`, with immutables masked, then reads every immutable through its getter,
 * checks that the guardian (and the slasher, with staking) is a multisig rather than a single key or the keeper, and
 * that the Claims root cosigner is a key of its own (not the keeper, not the guardian).
 * Exits non-zero on any mismatch. Read-only: it never signs anything.
 *
 *   forge build --root contracts && bun run scripts/verify-deploy.ts --rpc <url> [--manifest <path>]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, getAddress, http, parseAbi } from 'viem';

export type Artifact = {
  deployedBytecode: {
    object: string;
    immutableReferences?: Record<string, { start: number; length: number }[]>;
  };
};
export type Manifest = {
  chainId: number;
  addresses: Record<string, string>;
  args: Record<string, string | number>;
};
export type Chain = {
  chainId: () => Promise<number>;
  code: (address: string) => Promise<string | undefined>;
  read: (address: string, signature: string, args?: readonly unknown[]) => Promise<unknown>;
};

/** Blanks the immutable ranges, which legitimately differ from the build output. */
export function maskImmutables(code: string, artifact: Artifact): string {
  const chars = code.replace(/^0x/, '').toLowerCase().split('');
  for (const refs of Object.values(artifact.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) chars.fill('0', start * 2, (start + length) * 2);
  }
  return chars.join('');
}

export const CONTRACTS = {
  registry: 'SpindleRegistry',
  staking: 'SpindleStaking',
  claims: 'SpindleClaims',
  vault: 'BuyerVault',
} as const;

const sameValue = (a: unknown, b: unknown) =>
  typeof a === 'string' && a.startsWith('0x')
    ? String(b).toLowerCase() === a.toLowerCase()
    : String(a) === String(b);

const ZERO = '0x0000000000000000000000000000000000000000';

/** True when the manifest records a deploy made with NO_STAKING=1 (staking and spdl are the zero address). */
export function stakingSkipped(manifest: Manifest): boolean {
  return (manifest.addresses.staking ?? '').toLowerCase() === ZERO;
}

/** Returns what is wrong; empty means the deployment matches. */
export async function verifyDeployment(
  manifest: Manifest,
  artifacts: Record<string, Artifact>,
  chain: Chain,
): Promise<string[]> {
  const problems: string[] = [];
  const { addresses: a, args } = manifest;
  const live = await chain.chainId();
  if (live !== manifest.chainId) problems.push(`chain id is ${live}, manifest says ${manifest.chainId}`);
  const noStaking = stakingSkipped(manifest);

  for (const [key, name] of Object.entries(CONTRACTS)) {
    if (noStaking && key === 'staking') continue;
    const address = a[key];
    const artifact = artifacts[name];
    if (!address || !artifact) {
      problems.push(`${name}: missing from the manifest or the build`);
      continue;
    }
    const code = await chain.code(address);
    if (!code || code === '0x') {
      problems.push(`${name}: no code at ${address}`);
      continue;
    }
    if (maskImmutables(code, artifact) !== maskImmutables(artifact.deployedBytecode.object, artifact)) {
      problems.push(`${name}: bytecode at ${address} differs from this build`);
    }
  }

  const checks: [string, string, unknown, (readonly unknown[])?][] = [
    ['claims', 'function usdc() view returns (address)', a.usdc],
    ['claims', 'function poster() view returns (address)', args.keeper],
    ['claims', 'function guardian() view returns (address)', args.guardian],
    ['claims', 'function cosigner() view returns (address)', args.cosigner],
    ['claims', 'function maxEpochIncrease() view returns (uint256)', args.maxEpochIncrease],
    ['claims', 'function claimDelay() view returns (uint64)', args.claimDelay],
    ['claims', 'function epochSeconds() view returns (uint64)', args.epochSeconds],
    ['vault', 'function usdc() view returns (address)', a.usdc],
    ['vault', 'function permit2() view returns (address)', a.permit2],
    ['vault', 'function claims() view returns (address)', a.claims],
    ['vault', 'function treasury() view returns (address)', args.treasury],
    ['vault', 'function settler() view returns (address)', args.keeper],
    ['staking', 'function spdl() view returns (address)', a.spdl],
    ['staking', 'function registry() view returns (address)', a.registry],
    ['staking', 'function slasher() view returns (address)', args.slasher],
    ['staking', 'function slashRecipient() view returns (address)', args.slashRecipient],
    // Identity linking is off where no ERC-8004 registry exists: deployed with (and recorded as) address(0).
    ['registry', 'function identityRegistry() view returns (address)', a.erc8004Identity || ZERO],
    ...[0, 1, 2, 3, 4].map(
      (c) =>
        ['staking', 'function minStake(uint8) view returns (uint256)', args[`minStake${c}`], [c]] as [
          string,
          string,
          unknown,
          readonly unknown[],
        ],
    ),
  ];
  for (const [key, signature, want, callArgs] of checks) {
    if (noStaking && key === 'staking') continue;
    const label = `${key}.${signature.split(' ')[1]}${callArgs ? `[${callArgs}]` : ''}`;
    if (want === undefined) {
      problems.push(`${label}: not in the manifest`);
      continue;
    }
    try {
      const got = await chain.read(a[key] as string, signature, callArgs);
      if (!sameValue(want, got)) problems.push(`${label} is ${got}, manifest says ${want}`);
    } catch (err) {
      problems.push(`${label}: could not read (${err instanceof Error ? err.message.split('\n')[0] : err})`);
    }
  }
  problems.push(...(await checkRoleHolders(manifest, chain, noStaking)));
  problems.push(...checkCosigner(manifest));
  return problems;
}

/**
 * Audit M-1(a): every root needs the cosigner's approval next to the keeper's post, so the cosigner must be a second,
 * independent key: never the keeper (poster) and never the guardian. A missing value is already reported above.
 */
function checkCosigner(manifest: Manifest): string[] {
  const { cosigner, keeper, guardian } = manifest.args;
  if (typeof cosigner !== 'string' || !cosigner.startsWith('0x')) return [];
  const same = (x: unknown) => typeof x === 'string' && x.toLowerCase() === cosigner.toLowerCase();
  const problems: string[] = [];
  if (same(keeper))
    problems.push(`claims.cosigner ${cosigner} is the keeper: one hot key would both post and approve`);
  if (same(guardian))
    problems.push(`claims.cosigner ${cosigner} is the guardian: approving and vetoing are one key`);
  return problems;
}

/** EIP-7702 delegation designator (0xef0100 || address): an EOA that delegates is still a single key. */
const isDelegatedEoa = (code: string) => /^0xef0100[0-9a-f]{40}$/i.test(code);

/**
 * The guardian (and the slasher when staking is deployed) must not be a single key (audit M-4): no EOA, no
 * EIP-7702 account, no Safe with threshold 1, and never the keeper or a Safe the keeper signs for. A contract that
 * is not a Safe passes (its getters just don't answer).
 */
async function checkRoleHolders(manifest: Manifest, chain: Chain, noStaking: boolean): Promise<string[]> {
  const problems: string[] = [];
  const keeper = String(manifest.args.keeper ?? '').toLowerCase();
  const roles: [string, unknown][] = [['claims.guardian', manifest.args.guardian]];
  if (!noStaking) roles.push(['staking.slasher', manifest.args.slasher]);
  for (const [label, value] of roles) {
    if (typeof value !== 'string' || !value.startsWith('0x')) continue; // already reported as not in the manifest
    const holder = value.toLowerCase();
    if (holder === keeper) {
      problems.push(`${label} ${value} is the keeper: one hot key would both post and veto`);
      continue;
    }
    const code = await chain.code(value);
    if (!code || code === '0x' || isDelegatedEoa(code)) {
      problems.push(`${label} ${value} has no contract code: a single key (EOA), not a Safe`);
      continue;
    }
    try {
      const threshold = await chain.read(value, 'function getThreshold() view returns (uint256)');
      if (threshold !== undefined && BigInt(threshold as bigint) < 2n)
        problems.push(`${label} ${value} is a Safe with threshold ${threshold}: a single key`);
    } catch {
      // not a Safe
    }
    try {
      const owners = await chain.read(value, 'function getOwners() view returns (address[])');
      if (Array.isArray(owners) && owners.some((o) => String(o).toLowerCase() === keeper))
        problems.push(`${label} ${value} is a Safe the keeper signs for`);
    } catch {
      // not a Safe
    }
  }
  return problems;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rpc = opt('rpc');
  if (!rpc) throw new Error('usage: verify-deploy.ts --rpc <url> [--manifest <path>]');
  const root = new URL('../contracts/', import.meta.url).pathname;
  const client = createPublicClient({ transport: http(rpc) });
  const manifestPath = opt('manifest') ?? join(root, 'deployments', `${await client.getChainId()}.json`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  const artifacts = Object.fromEntries(
    Object.values(CONTRACTS).map((name) => [
      name,
      JSON.parse(readFileSync(join(root, 'out', `${name}.sol`, `${name}.json`), 'utf8')) as Artifact,
    ]),
  );
  const problems = await verifyDeployment(manifest, artifacts, {
    chainId: () => client.getChainId(),
    code: (address) => client.getCode({ address: getAddress(address) }),
    read: (address, signature, args) =>
      client.readContract({
        address: getAddress(address),
        abi: parseAbi([signature] as readonly string[]) as never,
        functionName: signature.split(' ')[1]?.split('(')[0] as never,
        args: args as never,
      }) as Promise<unknown>,
  });
  for (const p of problems) console.error(`MISMATCH ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(`OK: ${manifestPath} matches this build on chain ${manifest.chainId}`);
  if (stakingSkipped(manifest))
    console.log('NOTE: deployed without SpindleStaking (NO_STAKING=1); staking not checked');
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  });
}
