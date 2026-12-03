import { expect, test } from 'bun:test';
import {
  type Artifact,
  type Chain,
  CONTRACTS,
  type Manifest,
  maskImmutables,
  verifyDeployment,
} from '../scripts/verify-deploy';
import { APP_CHAIN_ID } from '../src/shared/chain';

const addr = (n: number) => `0x${String(n).padStart(40, '0')}`;
const artifact: Artifact = {
  deployedBytecode: { object: '0x6001aaaa6002', immutableReferences: { '7': [{ start: 2, length: 2 }] } },
};
const artifacts = Object.fromEntries(Object.values(CONTRACTS).map((n) => [n, artifact]));
const manifest: Manifest = {
  chainId: APP_CHAIN_ID,
  addresses: {
    usdc: addr(1),
    permit2: addr(2),
    spdl: addr(3),
    erc8004Identity: addr(4),
    registry: addr(5),
    staking: addr(6),
    claims: addr(7),
    vault: addr(8),
  },
  args: {
    treasury: addr(9),
    keeper: addr(10),
    guardian: addr(11),
    cosigner: addr(14),
    slasher: addr(12),
    slashRecipient: addr(13),
    maxEpochIncrease: '5000000000',
    claimDelay: 3600,
    epochSeconds: 3600,
    minStake0: 1,
    minStake1: 2,
    minStake2: 3,
    minStake3: 4,
    minStake4: 5,
  },
};
const honest = (over: Partial<Record<string, unknown>> = {}, code = '0x6001bbbb6002'): Chain => ({
  chainId: async () => APP_CHAIN_ID,
  code: async () => code,
  read: async (address, signature, args) => {
    const fn = signature.split(' ')[1]?.split('(')[0] as string;
    if (`${address}.${fn}` in over) return over[`${address}.${fn}`];
    if (fn === 'minStake') return BigInt((args?.[0] as number) + 1);
    const a = manifest.args;
    const m = manifest.addresses;
    const table: Record<string, unknown> = {
      usdc: m.usdc,
      poster: a.keeper,
      guardian: a.guardian,
      cosigner: a.cosigner,
      maxEpochIncrease: 5000000000n,
      claimDelay: 3600n,
      epochSeconds: 3600n,
      permit2: m.permit2,
      claims: m.claims,
      treasury: a.treasury,
      settler: a.keeper,
      spdl: m.spdl,
      registry: m.registry,
      slasher: a.slasher,
      slashRecipient: a.slashRecipient,
      identityRegistry: m.erc8004Identity,
    };
    return table[fn];
  },
});

test('immutables are masked and nothing else is', () => {
  expect(maskImmutables('0x6001bbbb6002', artifact)).toBe(
    maskImmutables(artifact.deployedBytecode.object, artifact),
  );
  expect(maskImmutables('0x6001bbbb6003', artifact)).not.toBe(
    maskImmutables(artifact.deployedBytecode.object, artifact),
  );
});

test('a matching deployment passes, whatever the immutable values', async () => {
  expect(await verifyDeployment(manifest, artifacts, honest())).toEqual([]);
});

test('other code at an address fails', async () => {
  const p = await verifyDeployment(manifest, artifacts, honest({}, '0x6001bbbb6003'));
  expect(p.filter((x) => x.includes('differs from this build'))).toHaveLength(4);
});

test('no code fails', async () => {
  const p = await verifyDeployment(manifest, artifacts, honest({}, '0x'));
  expect(p.filter((x) => x.includes('no code'))).toHaveLength(4);
});

test('a wrong role fails, naming it', async () => {
  const p = await verifyDeployment(manifest, artifacts, honest({ [`${addr(7)}.guardian`]: addr(99) }));
  expect(p).toHaveLength(1);
  expect(p[0]).toContain('claims.guardian');
});

test('a wrong parameter fails', async () => {
  const p = await verifyDeployment(manifest, artifacts, honest({ [`${addr(7)}.claimDelay`]: 1n }));
  expect(p[0]).toContain('claimDelay');
});

test('the wrong chain fails', async () => {
  const chain = { ...honest(), chainId: async () => 1 };
  expect((await verifyDeployment(manifest, artifacts, chain))[0]).toContain('chain id is 1');
});

test('a getter that cannot be read fails rather than passes', async () => {
  const chain = {
    ...honest(),
    read: async () => {
      throw new Error('reverted');
    },
  };
  expect((await verifyDeployment(manifest, artifacts, chain)).length).toBeGreaterThan(0);
});

test('a NO_STAKING deploy skips staking and still checks the rest', async () => {
  const zero = addr(0);
  const noStaking: Manifest = {
    ...manifest,
    addresses: { ...manifest.addresses, staking: zero, spdl: zero },
  };
  const touched: string[] = [];
  const chain = honest();
  const spy: Chain = {
    ...chain,
    code: async (a) => {
      touched.push(a);
      return chain.code(a);
    },
    read: async (a, s, args) => {
      touched.push(a);
      return chain.read(a, s, args);
    },
  };
  expect(await verifyDeployment(noStaking, artifacts, spy)).toEqual([]);
  expect(touched).not.toContain(zero);
  expect(await verifyDeployment(noStaking, artifacts, honest({ [`${addr(7)}.poster`]: addr(99) }))).toEqual([
    `claims.poster() is ${addr(99)}, manifest says ${addr(10)}`,
  ]);
});

test('identity linking off: a zero or missing identity registry matches a registry deployed with address(0)', async () => {
  const zero = '0x0000000000000000000000000000000000000000';
  const off = { ...manifest, addresses: { ...manifest.addresses, erc8004Identity: zero } };
  const chain = honest({ [`${addr(5)}.identityRegistry`]: zero });
  expect(await verifyDeployment(off, artifacts, chain)).toEqual([]);
  const { erc8004Identity: _, ...withoutIdentity } = manifest.addresses;
  expect(await verifyDeployment({ ...manifest, addresses: withoutIdentity }, artifacts, chain)).toEqual([]);
  // a registry wired to some identity contract while the manifest says off is still caught
  expect((await verifyDeployment(off, artifacts, honest()))[0]).toContain('registry.identityRegistry');
});

/** honest(), but the role holders get their own code and Safe getters. */
const withRoles = (
  roles: Record<string, { code: string; threshold?: bigint; owners?: string[] }>,
  over: Partial<Record<string, unknown>> = {},
): Chain => {
  const chain = honest(over);
  return {
    ...chain,
    code: async (a) => roles[a]?.code ?? chain.code(a),
    read: async (a, signature, args) => {
      const role = roles[a];
      if (!role) return chain.read(a, signature, args);
      if (signature.includes('getThreshold') && role.threshold !== undefined) return role.threshold;
      if (signature.includes('getOwners') && role.owners) return role.owners;
      throw new Error('execution reverted');
    },
  };
};
const guardian = manifest.args.guardian as string;
const slasher = manifest.args.slasher as string;
const keeper = manifest.args.keeper as string;

test('a guardian with no code (an EOA or an EIP-7702 account) is a problem', async () => {
  const eoa = await verifyDeployment(manifest, artifacts, withRoles({ [guardian]: { code: '0x' } }));
  expect(eoa).toEqual([`claims.guardian ${guardian} has no contract code: a single key (EOA), not a Safe`]);
  const delegated = withRoles({ [guardian]: { code: `0xef0100${'ab'.repeat(20)}` } });
  expect(await verifyDeployment(manifest, artifacts, delegated)).toHaveLength(1);
});

test('the slasher is checked only when staking is deployed', async () => {
  const chain = withRoles({ [slasher]: { code: '0x' } });
  expect((await verifyDeployment(manifest, artifacts, chain))[0]).toContain('staking.slasher');
  const zero = addr(0);
  const noStaking = { ...manifest, addresses: { ...manifest.addresses, staking: zero, spdl: zero } };
  expect(await verifyDeployment(noStaking, artifacts, chain)).toEqual([]);
});

test('a guardian that is the keeper, a 1-of-n Safe or a Safe the keeper signs for is a problem', async () => {
  const same = { ...manifest, args: { ...manifest.args, guardian: keeper } };
  const p = await verifyDeployment(same, artifacts, honest({ [`${addr(7)}.guardian`]: keeper }));
  expect(p).toEqual([`claims.guardian ${keeper} is the keeper: one hot key would both post and veto`]);
  const code = '0x6001cccc6002';
  const oneKey = withRoles({ [guardian]: { code, threshold: 1n, owners: [addr(50), addr(51)] } });
  expect(await verifyDeployment(manifest, artifacts, oneKey)).toEqual([
    `claims.guardian ${guardian} is a Safe with threshold 1: a single key`,
  ]);
  const keeperSigns = withRoles({ [guardian]: { code, threshold: 2n, owners: [addr(50), keeper] } });
  expect(await verifyDeployment(manifest, artifacts, keeperSigns)).toEqual([
    `claims.guardian ${guardian} is a Safe the keeper signs for`,
  ]);
  const good = withRoles({ [guardian]: { code, threshold: 2n, owners: [addr(50), addr(51), addr(52)] } });
  expect(await verifyDeployment(manifest, artifacts, good)).toEqual([]);
});

test('the cosigner is read from Claims and must be its own key', async () => {
  const cosigner = manifest.args.cosigner as string;
  const wrong = await verifyDeployment(manifest, artifacts, honest({ [`${addr(7)}.cosigner`]: addr(99) }));
  expect(wrong).toEqual([`claims.cosigner() is ${addr(99)}, manifest says ${cosigner}`]);

  const { cosigner: _, ...withoutCosigner } = manifest.args;
  expect(await verifyDeployment({ ...manifest, args: withoutCosigner }, artifacts, honest())).toEqual([
    'claims.cosigner(): not in the manifest',
  ]);

  const asKeeper = { ...manifest, args: { ...manifest.args, cosigner: keeper } };
  expect(await verifyDeployment(asKeeper, artifacts, honest({ [`${addr(7)}.cosigner`]: keeper }))).toEqual([
    `claims.cosigner ${keeper} is the keeper: one hot key would both post and approve`,
  ]);
  const asGuardian = { ...manifest, args: { ...manifest.args, cosigner: guardian } };
  expect(
    await verifyDeployment(asGuardian, artifacts, honest({ [`${addr(7)}.cosigner`]: guardian })),
  ).toEqual([`claims.cosigner ${guardian} is the guardian: approving and vetoing are one key`]);
});
