// Auto-upload jobs: an authenticated algorithm account validates URL transformers and
// manages/runs own scheduler jobs. Charging happens once on creation, inside the
// service, after all validation; validation, updates and run-now are free.
import type { AlgorithmNode } from '../node.js';
import { readJson } from '../../shared/node/http.js';
import type {
  AutoUploadCreateResponse,
  AutoUploadDeleteResponse,
  AutoUploadJobInput,
  AutoUploadJobPatch,
  AutoUploadJobResponse,
  AutoUploadJobsResponse,
  AutoUploadTransformRequest,
  AutoUploadTransformResult,
} from '../../shared/protocol.js';

export function registerAutoUploadRoutes(node: AlgorithmNode): void {
  const router = node.router;

  // Compile (and, when input is given, run) a transformer without storing or charging.
  // Compile/test failures are a normal 200 `{ok:false,error}` result, not an HTTP error.
  router.post('/v1/auto-upload/validate', async (ctx) => {
    node.auth.require(ctx);
    const body = await readJson<AutoUploadTransformRequest>(ctx.req, 256 * 1024);
    return node.autoUpload.validate(body) satisfies AutoUploadTransformResult;
  });

  router.get('/v1/auto-upload/jobs', (ctx) => {
    const account = node.auth.require(ctx);
    return { jobs: node.autoUpload.list(account) } satisfies AutoUploadJobsResponse;
  });

  router.post('/v1/auto-upload/jobs', async (ctx) => {
    const account = node.auth.require(ctx);
    const body = await readJson<AutoUploadJobInput>(ctx.req, 256 * 1024);
    return node.autoUpload.create(account, body, ctx) satisfies AutoUploadCreateResponse;
  });

  router.patch('/v1/auto-upload/jobs/:id', async (ctx) => {
    const account = node.auth.require(ctx);
    const body = await readJson<AutoUploadJobPatch>(ctx.req, 128 * 1024);
    return { job: node.autoUpload.update(account, ctx.params.id, body) } satisfies AutoUploadJobResponse;
  });

  router.delete('/v1/auto-upload/jobs/:id', (ctx) => {
    const account = node.auth.require(ctx);
    node.autoUpload.remove(account, ctx.params.id);
    return { ok: true } satisfies AutoUploadDeleteResponse;
  });

  router.post('/v1/auto-upload/jobs/:id/run', async (ctx) => {
    const account = node.auth.require(ctx);
    // The bridge sends an empty JSON object; consume it so keep-alive connections stay
    // clean, but the body has no effect on the run.
    await readJson<Record<string, unknown>>(ctx.req, 64 * 1024);
    return { job: await node.autoUpload.runNow(account, ctx.params.id) } satisfies AutoUploadJobResponse;
  });
}
