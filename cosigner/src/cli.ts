/**
 * Local / test runner. Reads the same settings as the Worker from the environment.
 *   bun src/cli.ts --once     one pass; exit 0 signed/idle/waiting, 2 refused, 1 error
 *   bun src/cli.ts            a pass every 2 minutes
 */
import { type CosignerEnv, depsFromEnv, runOnce } from './run';

const INTERVAL_MS = 120_000;

async function main() {
  const deps = depsFromEnv(process.env as CosignerEnv);
  deps.log('info', 'cosigner started', { address: deps.account.address, claims: deps.config.claims });
  if (process.argv.includes('--once')) {
    const r = await runOnce(deps);
    process.exit(r.kind === 'reject' ? 2 : r.kind === 'error' ? 1 : 0);
  }
  for (;;) {
    await runOnce(depsFromEnv(process.env as CosignerEnv)); // fresh deps: chain reads pin a new block per pass
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
}

main().catch((err) => {
  console.error(JSON.stringify({ level: 'error', msg: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
