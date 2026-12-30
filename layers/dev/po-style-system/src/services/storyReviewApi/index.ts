import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Hono } from 'hono';
import { Check } from 'typebox/value';

import { DispositionBody, RequestBody } from '../../schemas/apiContracts';
import type { StoryReviewSession } from '../storyReview/session';
import type { StoryReview } from '../storyReview/type';
import type { TargetRevision } from '../storyTargetApproval/type';

type Ledger = Pick<StoryReviewSession, 'root' | 'state' | 'target'>;
function targetFor(row: StoryReview, targets: TargetRevision[]) {
  return targets.findLast(
    (t) => t.artifactId === row.artifactId && t.provenance.checkoutRoot === row.provenance.checkoutRoot,
  );
}
function revision(row: StoryReview, target?: TargetRevision) {
  const { reviewId, artifactId, status, revision } = row;
  const findingCounts = { error: 0, warn: 0, human: 0 };
  for (const finding of row.findings) findingCounts[finding.severity]++;
  return {
    reviewId,
    artifactId,
    status,
    revision,
    findingCounts,
    targetApprovalStatus: target?.state ?? 'none',
    stale: status === 'stale' || status === 'evidence-missing' || target?.state === 'stale',
  };
}
export function subscribeStoryReviews(
  { state, root, target }: Ledger,
  publish: (payload: ReturnType<typeof revision>) => void,
) {
  let active = true;
  const stop = state.subscribe((row) => {
    if (row.provenance.checkoutRoot !== root) return;
    void target
      .snapshot(row.artifactId)
      .then((targets) => {
        if (active) publish(revision(row, targetFor(row, targets)));
      })
      .catch(() => {
        /* Rehydrate from the durable ledger on reconnect. */
      });
  });
  return () => {
    active = false;
    stop();
  };
}
function detail(row: StoryReview, targets: TargetRevision[]) {
  const target = targetFor(row, targets);
  const { checkoutRoot: _, ...provenance } = row.provenance;
  return {
    ...revision(row, target),
    provenance,
    capturedAt: row.capturedAt,
    findings: row.findings,
    evaluations: row.evaluations,
    dispositions: row.dispositions,
    humanApproval: row.humanApproval,
    reason: row.reason,
    approvalId: target?.approvalId,
    contentDigest: target?.contentDigest,
    inspection: target?.inspection,
  };
}
export function createStoryReviewApi(resolve: () => StoryReviewSession | undefined): PoApi {
  return {
    basePath: 'story-review',
    start(context) {
      const app = new Hono<{ Variables: { session: StoryReviewSession; row: StoryReview } }>();
      app.onError((error, c) => {
        const status = 'status' in error ? error.status : undefined;
        if (status === 400 || status === 403 || status === 404 || status === 409 || status === 422)
          return c.json({ error: error.message }, status);
        return c.json({ error: 'Story review unavailable.' }, 503);
      });
      app.use('*', async (c, next) => {
        c.header('Cache-Control', 'private, no-store');
        const session = resolve();
        if (!session) return c.json({ error: 'Story review unavailable.' }, 404);
        if (
          context.scope !== 'session' ||
          context.sessionId !== session.sessionId ||
          context.workspaceRoot !== session.root
        )
          return c.json({ error: 'Wrong session or checkout.' }, 403);
        c.set('session', session);
        return next();
      });
      app.get('/reviews', async (c) => {
        const { sessionId, state, root } = c.var.session;
        const rows = (await state.list()).filter((row) => row.provenance.checkoutRoot === root);
        const targets = await c.var.session.target.reconcile();
        return c.json({ sessionId, items: rows.map((row) => detail(row, targets)) });
      });
      app.use('/reviews/:id/*', async (c, next) => {
        const { state, root } = c.var.session;
        const rows = (await state.list()).filter(
          (row) => row.reviewId === c.req.param('id') && row.provenance.checkoutRoot === root,
        );
        if (rows.length !== 1) return c.json({ error: 'Review not found.' }, 404);
        c.set('row', rows[0]!);
        return next();
      });
      app.get('/reviews/:id', async (c) => c.json(detail(c.var.row, await c.var.session.target.reconcile())));
      app.get('/reviews/:id/frames/:frameId', async (c) => {
        const frames = c.var.row.provenance.frameManifest.filter((frame) => frame.frameId === c.req.param('frameId'));
        if (frames.length !== 1) return c.json({ error: 'Frame not found.' }, 404);
        const frame = frames[0]!;
        const bytes = await c.var.session.readFrame(frame.path).catch(() => undefined);
        if (!bytes || sha256(bytes) !== frame.sha256) return c.json({ error: 'Evidence missing or changed.' }, 422);
        return c.body(new Uint8Array(bytes), 200, { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff' });
      });
      app.post('/reviews/:id/rerun', async (c) => {
        const { reviews, root } = c.var.session;
        return c.json(await reviews.enqueue(c.var.row.artifactId, root, false, true));
      });
      app.post('/reviews/:id/requests', async (c) => {
        const body: unknown = await c.req.json().catch(() => null);
        if (!Check(RequestBody, body)) return c.json({ error: 'Invalid review request.' }, 400);
        return c.json(await c.var.session.requests.request({ ...body, reviewId: c.var.row.reviewId }));
      });
      app.post('/reviews/:id/dispositions', async (c) => {
        const body: unknown = await c.req.json().catch(() => null);
        if (!Check(DispositionBody, body)) return c.json({ error: 'Invalid person disposition.' }, 400);
        return c.json(await c.var.session.requests.person({ ...body, reviewId: c.var.row.reviewId }));
      });
      return { fetch: (request) => app.fetch(request), close() {} };
    },
  };
}
