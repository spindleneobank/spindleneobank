/** One cosigner pass: fetch the pending root, verify it against the chain, sign and upload it, or refuse. */
import type { LocalAccount } from 'viem';
import { type Address, getAddress, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { type Fetch, httpApi, type SpindleApi } from './api';
import { rpcChain } from './chain';
import { type ChainReader, type CosignerConfig, rootApprovalTypedData, verifyPending } from './verify';

export type RunResult =
  | { kind: 'idle' }
  | { kind: 'signed'; epoch: string; root: string; totalEarned: string }
  | { kind: 'wait' | 'reject'; epoch: string; reason: string; details?: Record<string, string> }
  | { kind: 'error'; error: string };

export interface RunDeps {
  account: LocalAccount;
  config: Omit<CosignerConfig, 'self'>;
  chain: ChainReader;
  api: SpindleApi;
  log(level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void;
  /** Called for refusals (`reject`) only. */
  alert?(text: string): Promise<void>;
}

export const jsonLog: RunDeps['log'] = (level, msg, fields = {}) => {
  const line = JSON.stringify({ level, msg, ...fields, time: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else console.log(line);
};

export async function runOnce(d: RunDeps): Promise<RunResult> {
  const cfg: CosignerConfig = { ...d.config, self: d.account.address };
  let result: RunResult;
  try {
    const p = await d.api.pending();
    if (!p) {
      d.log('info', 'no root waiting for a cosignature');
      return { kind: 'idle' };
    }
    const verdict = await verifyPending(p, cfg, d.chain, d.api);
    if (p.previousEpoch !== null && verdict.ok && p.previousEpoch !== (await d.chain.lastEpoch()))
      d.log('warn', 'API previousEpoch differs from SpindleClaims.lastEpoch (the chain value was used)', {
        api: p.previousEpoch.toString(),
      });
    if (!verdict.ok) {
      result = {
        kind: verdict.kind,
        epoch: p.epoch.toString(),
        reason: verdict.reason,
        details: verdict.details,
      };
    } else {
      const signature = await d.account.signTypedData(
        rootApprovalTypedData(getAddress(cfg.claims), cfg.chainId, {
          epoch: verdict.epoch,
          root: verdict.root,
          totalEarned: verdict.totalEarned,
        }),
      );
      await d.api.submit(verdict.epoch, signature);
      result = {
        kind: 'signed',
        epoch: verdict.epoch.toString(),
        root: verdict.root,
        totalEarned: verdict.totalEarned.toString(),
      };
    }
  } catch (err) {
    result = { kind: 'error', error: err instanceof Error ? err.message : String(err) };
  }
  if (result.kind === 'signed') d.log('info', 'root approved and cosignature uploaded', result);
  else if (result.kind === 'wait') d.log('info', 'root not signed yet', result);
  else if (result.kind === 'reject') {
    d.log('error', 'ROOT REFUSED: not signing', result);
    await d
      .alert?.(
        `[spindle cosigner] refused epoch ${result.epoch}: ${result.reason}\n${JSON.stringify(result.details ?? {})}`,
      )
      .catch((err) => d.log('error', 'alert delivery failed', { err: String(err) }));
  } else if (result.kind === 'error') d.log('error', 'cosigner run failed; retrying next run', result);
  return result;
}

/** Plain settings, as Worker vars or process env. */
export interface CosignerEnv {
  COSIGNER_PRIVATE_KEY?: string;
  API_URL?: string;
  RPC_URL?: string;
  CLAIMS_ADDRESS?: string;
  CHAIN_ID?: string;
  ALERT_WEBHOOK_URL?: string;
}

/** Builds the run from settings. Throws (without ever echoing the key) when a setting is missing or malformed. */
export function depsFromEnv(env: CosignerEnv, fetchFn: Fetch = (u, i) => fetch(u, i)): RunDeps {
  const key = env.COSIGNER_PRIVATE_KEY?.trim() ?? '';
  if (!/^0x[0-9a-fA-F]{64}$/.test(key))
    throw new Error('COSIGNER_PRIVATE_KEY is missing or not a 0x 32-byte hex key');
  const { API_URL, RPC_URL, CLAIMS_ADDRESS, CHAIN_ID } = env;
  if (!API_URL || !/^https?:\/\//.test(API_URL)) throw new Error('API_URL is missing');
  if (!RPC_URL || !/^https?:\/\//.test(RPC_URL)) throw new Error('RPC_URL is missing');
  if (!CLAIMS_ADDRESS || !isAddress(CLAIMS_ADDRESS, { strict: false }))
    throw new Error('CLAIMS_ADDRESS is missing');
  const chainId = Number(CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('CHAIN_ID is missing');
  const claims = CLAIMS_ADDRESS.toLowerCase() as Address;
  const hook = env.ALERT_WEBHOOK_URL?.trim();
  return {
    account: privateKeyToAccount(key as `0x${string}`),
    config: { chainId, claims },
    chain: rpcChain(RPC_URL, claims),
    api: httpApi(API_URL, fetchFn),
    log: jsonLog,
    alert: hook
      ? async (text) => {
          const res = await fetchFn(hook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text, content: text }),
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) throw new Error(`webhook answered ${res.status}`);
        }
      : undefined,
  };
}
