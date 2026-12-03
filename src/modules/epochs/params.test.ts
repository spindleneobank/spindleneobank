import { expect, test } from 'bun:test';
import { checkClaimsParams, claimsParamMismatches } from './poster';
import { closedEpochAt, epochStarted } from './service';

const cfg = { epochSeconds: 3600, claimDelaySeconds: 43_200 };

test('matching SpindleClaims parameters are fine', () => {
  expect(claimsParamMismatches({ claimDelay: 43_200n, epochSeconds: 3600n }, cfg)).toEqual([]);
});

test('a SpindleClaims without the epochSeconds getter (before the epoch bound) only has its delay checked', () => {
  expect(claimsParamMismatches({ claimDelay: 43_200n, epochSeconds: null }, cfg)).toEqual([]);
  expect(claimsParamMismatches({ claimDelay: 3600n, epochSeconds: null }, cfg)).toEqual([
    'SpindleClaims.claimDelay is 3600, CLAIM_DELAY_SECONDS is 43200',
  ]);
});

test('a different epoch length is reported', () => {
  expect(claimsParamMismatches({ claimDelay: 43_200n, epochSeconds: 7200n }, cfg)).toEqual([
    'SpindleClaims.epochSeconds is 7200, EPOCH_SECONDS is 3600',
  ]);
});

test('the startup check reports mismatches against the config (defaults: 3600 s epochs and delay)', async () => {
  expect(await checkClaimsParams(async () => ({ claimDelay: 3600n, epochSeconds: null }))).toEqual([]);
  expect(await checkClaimsParams(async () => ({ claimDelay: 3600n, epochSeconds: 60n }))).toHaveLength(1);
});

test('the epoch the poster builds (the closed hour) has always started; the one after the current has not', () => {
  const now = new Date(1_796_234_400_000 + 125_000); // 2:05 into an hour
  const closed = closedEpochAt(now);
  expect(epochStarted(closed, now)).toBe(true);
  expect(epochStarted(closed + 1n, now)).toBe(true); // the current hour
  expect(epochStarted(closed + 2n, now)).toBe(false); // SpindleClaims: EpochInFuture
});
