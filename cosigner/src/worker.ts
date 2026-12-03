/** Cloudflare Worker entry: a cron trigger (wrangler.toml) runs one cosigner pass. No fetch handler, no state. */
import { type CosignerEnv, depsFromEnv, jsonLog, runOnce } from './run';

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  async scheduled(_event: unknown, env: CosignerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        try {
          await runOnce(depsFromEnv(env));
        } catch (err) {
          jsonLog('error', 'cosigner misconfigured', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })(),
    );
  },
};
