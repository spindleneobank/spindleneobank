import { APP_CHAIN_ID } from '@spindle/shared/chain';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../env.schema';

const base = {
  VITE_API_URL: 'http://127.0.0.1:7200',
  VITE_APP_URL: 'http://127.0.0.1:7000',
  VITE_RPC_URL: 'http://127.0.0.1:7245',
  VITE_REOWN_PROJECT_ID: 'x',
  VITE_EXPLORER_URL: 'https://e.test',
  VITE_USDC_ADDRESS: '0x0000000000000000000000000000000000000001',
  VITE_PERMIT2_ADDRESS: '0x0000000000000000000000000000000000000002',
  VITE_REGISTRY_ADDRESS: '0x0000000000000000000000000000000000000003',
  VITE_STAKING_ADDRESS: '0x0000000000000000000000000000000000000004',
  VITE_CLAIMS_ADDRESS: '0x0000000000000000000000000000000000000005',
  VITE_VAULT_ADDRESS: '0x0000000000000000000000000000000000000006',
  VITE_SPDL_ADDRESS: '0x0000000000000000000000000000000000000007',
};

describe('parseEnv', () => {
  it('accepts a valid env and defaults to Elysium (99901) / mock off', () => {
    const e = parseEnv(base);
    expect(e.chainId).toBe(APP_CHAIN_ID);
    expect(e.chainId).toBe(99901);
    expect(e.mock).toBe(false);
  });
  it('publicApiUrl defaults to VITE_API_URL and can be set separately', () => {
    expect(parseEnv(base).publicApiUrl).toBe('http://127.0.0.1:7200');
    expect(parseEnv({ ...base, VITE_PUBLIC_API_URL: 'https://api.example.com/' }).publicApiUrl).toBe(
      'https://api.example.com',
    );
  });
  it('rejects a missing VITE_API_URL', () => {
    const { VITE_API_URL: _omit, ...rest } = base;
    expect(() => parseEnv(rest)).toThrow(/VITE_API_URL/);
  });
  it('rejects bad addresses and mock flag', () => {
    expect(() => parseEnv({ ...base, VITE_USDC_ADDRESS: 'nope' })).toThrow(/VITE_USDC_ADDRESS/);
    expect(() => parseEnv({ ...base, VITE_API_MOCK: 'yes' })).toThrow(/VITE_API_MOCK/);
  });
  it('staking is optional: both addresses empty turns it off, staking without the token is refused', () => {
    expect(parseEnv(base).stakingEnabled).toBe(true);
    const off = parseEnv({ ...base, VITE_STAKING_ADDRESS: '', VITE_SPDL_ADDRESS: '' });
    expect(off.stakingEnabled).toBe(false);
    expect(off.addresses.staking).toBeUndefined();
    const { VITE_STAKING_ADDRESS: _s, VITE_SPDL_ADDRESS: _p, ...unset } = base;
    expect(parseEnv(unset).stakingEnabled).toBe(false);
    expect(() => parseEnv({ ...base, VITE_SPDL_ADDRESS: '' })).toThrow(/needs VITE_SPDL_ADDRESS/);
    // the token alone is fine (homepage contract address before staking exists)
    const tokenOnly = parseEnv({ ...base, VITE_STAKING_ADDRESS: '' });
    expect(tokenOnly.stakingEnabled).toBe(false);
    expect(tokenOnly.addresses.spdl).toBe('0x0000000000000000000000000000000000000007');
    expect(() => parseEnv({ ...base, VITE_STAKING_ADDRESS: 'nope' })).toThrow(/VITE_STAKING_ADDRESS/);
  });
});
