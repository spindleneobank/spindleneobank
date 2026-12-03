import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { ipKey, rateLimit } from '../../lib/ratelimit';
import { GetEpochsReq } from '../../shared/api/public';
import claimsRoutes from '../claims/routes';
import { pendingApprovalView, submitCosignature } from './cosign';
import { epochTreePath, latestEpochView, listEpochs } from './service';

const EPOCH_RE = /^\d{1,18}$/;
const CosignatureReq = z.object({ signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/) });
/** Public and unauthenticated (the signature authenticates itself): limited per IP like the other public POSTs. */
const cosignLimit = rateLimit({ name: 'epoch_cosign_ip', key: ipKey, points: 30, windowSec: 600 });

/** Mounts the public epoch routes and the claims routes (`/v1/app/claim/proof`, `/v1/app/claims`). */
export default function epochRoutes(app: Hono<Env>): void {
  claimsRoutes(app);

  app.get('/v1/epochs', async (c) => {
    const parsed = GetEpochsReq.safeParse(c.req.query());
    if (!parsed.success) throw new AppError('VALIDATION', 'Invalid query.', 400, parsed.error.issues);
    c.header('cache-control', 'public, max-age=15');
    return c.json(await listEpochs(parsed.data));
  });

  app.get('/v1/epochs/latest', async (c) => {
    c.header('cache-control', 'public, max-age=30');
    return c.json(await latestEpochView());
  });

  // The root the poster waits to post, with every leaf, for the independent cosigner (`cosigner/`) to check.
  app.get('/v1/epochs/pending-approval', async (c) => {
    c.header('cache-control', 'no-store');
    return c.json(await pendingApprovalView());
  });

  app.post('/v1/epochs/:epoch/cosignature', cosignLimit, async (c) => {
    const raw = c.req.param('epoch');
    if (!EPOCH_RE.test(raw)) throw new AppError('VALIDATION', 'Invalid epoch.', 400);
    const parsed = CosignatureReq.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new AppError('VALIDATION', 'Invalid request body.', 400);
    return c.json(await submitCosignature(BigInt(raw), parsed.data.signature));
  });

  app.get('/v1/epochs/:epoch/tree', async (c) => {
    const raw = c.req.param('epoch');
    if (!EPOCH_RE.test(raw)) throw new AppError('VALIDATION', 'Invalid epoch.', 400);
    const path = await epochTreePath(BigInt(raw));
    // Files are written tmp+rename, so an open handle always sees a complete tree.
    return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  });
}
