import fs from 'node:fs/promises';
import path from 'node:path';

import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Check } from 'typebox/value';
import { expect, it, vi } from 'vitest';

import { apiContracts, StoryRevision } from '../../src/schemas/apiContracts';
import { STYLE_SYSTEM_HEADLESS_HOST } from '../../src/schemas/contracts';
import { RenderImagesStore } from '../../src/services/renderImages';
import { createReviewSession, type StoryReviewSession } from '../../src/services/storyReview/session';
import type { StoryReview } from '../../src/services/storyReview/type';
import { createStoryReviewApi, subscribeStoryReviews } from '../../src/services/storyReviewApi';
import { createStoryReviewChannel } from '../../src/services/storyReviewApi/channel';
import { createStoryReviewRequests } from '../../src/services/storyReviewRequests';
import { createStoryReviewRubric } from '../../src/services/storyReviewRubric';
import { createStoryReviewState } from '../../src/services/storyReviewState';
import { createStoryTargetApproval } from '../../src/services/storyTargetApproval';
import { fixture } from './storyReviewFixture';

async function setup() {
  const { root, files, review } = await fixture();
  const sessionId = 'session';
  const temporaryDirectory = path.join(root, 'temp');
  const artifactDirectory = path.join(root, 'artifacts');
  await fs.mkdir(temporaryDirectory);
  await fs.mkdir(artifactDirectory);
  const store = () =>
    new RenderImagesStore({
      fs: files,
      path,
      sessionId,
      temporaryDirectory,
      artifactRoot: async () => artifactDirectory,
    });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXYAAAAASUVORK5CYII=';
  const png = new Uint8Array(Buffer.from(data, 'base64'));
  const signal = new AbortController().signal;
  const saved = await store().saveEvidence(
    { componentName: 'View', appPath: '.' },
    [{ data, mimeType: 'image/png' }],
    { ...review.provenance, frameManifest: [{ frameId: 'rest', path: '', sha256: sha256(png) }] },
    signal,
  );
  expect(saved.artifact.evidenceState).toBe('durable');
  await fs.rm(temporaryDirectory, { recursive: true });
  const row: StoryReview = {
    ...review,
    artifactId: saved.artifact.id,
    provenance: saved.provenance!,
    revision: 1,
    capturedAt: 1,
    attempts: [],
    humanApproval: 'not-granted',
    dispositions: [],
    evaluations: [],
    findings: [
      {
        findingId: 'f',
        frameId: 'rest',
        severity: 'warn',
        ruleId: 'rule',
        message: 'contrast',
        expected: 'Increase contrast',
        phase: 'after',
      },
    ],
  };
  const admit = vi.fn(async () => {});
  const enqueue = vi.fn(async () => ({ status: 'queued' }));
  const readFrame = vi.fn((location: string) => store().readFrame(location, signal));
  const build = vi.fn().mockResolvedValue({ input: { proposalId: 'p' } });
  const current = async () => true;
  const decision = {
    approvalId: 'card',
    correlationId: '1'.repeat(64),
    operation: { kind: 'codemode' as const, name: 'design.requestTargetApproval' },
    requirement: 'human' as const,
    state: 'pending' as const,
  };
  const approval = {
    submit: async () => ({ id: 'card' }),
    registerExecutor: () => () => {},
    listDecisions: async () => [decision],
    decisionStatus: async () => decision,
  };
  function open() {
    const state = createStoryReviewState<StoryReview>({ fs: files, path, sessionId, piAgentDirectory: root });
    const requests = createStoryReviewRequests({
      state,
      root,
      admit,
      guard: async () => {},
      readFrame,
      current,
      proposal: { build },
    });
    return {
      state,
      root,
      sessionId,
      target: createStoryTargetApproval({
        state,
        fs: files,
        path,
        checkoutRoot: root,
        readFrame,
        current,
        resolveApproval: () => approval,
      }),
      requests,
      current,
      readFrame,
      reviews: { enqueue },
    } as unknown as StoryReviewSession;
  }
  let session = open();
  await session.state.put(row);
  const api = createStoryReviewApi(() => session);
  const context = { scope: 'session', workspaceRoot: root, sessionId } as PoApiContext;
  const call = async (path: string, body?: unknown, ctx = context) =>
    api
      .start(ctx)
      .fetch(
        new Request(
          'http://test/reviews' + path,
          body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
        ),
      );
  return {
    session,
    row,
    context,
    call,
    admit,
    enqueue,
    build,
    png,
    readFrame,
    restart: () => {
      session = open();
    },
  };
}
const request = {
  requestId: 'phone',
  reviewRevision: 1,
  kind: 'fix',
  findingIds: ['f'],
  notes: [{ findingId: 'f', text: 'Improve contrast' }],
};
it('authorizes the mount and saved checkout, reruns only the bound artifact, and verifies frame bytes', async () => {
  const { call, context, session, row, enqueue, readFrame, png } = await setup();
  for (const ctx of [
    { ...context, sessionId: 'other' },
    { ...context, workspaceRoot: 'other' },
  ])
    expect((await call('', undefined, ctx)).status).toBe(403);
  await session.state.put({
    ...row,
    reviewId: 'other',
    provenance: { ...row.provenance, checkoutRoot: session.root + '-other' },
  });
  expect((await call('/other')).status).toBe(404);
  expect((await call('/other/rerun', {})).status).toBe(404);
  expect((await call('/review/rerun', {})).status).toBe(200);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(row.artifactId, session.root, false, true);
  expect((await call('/review/frames/other')).status).toBe(404);
  expect(readFrame).not.toHaveBeenCalled();
  const frame = await call('/review/frames/rest');
  expect(new Uint8Array(await frame.arrayBuffer())).toEqual(png);
  expect(readFrame).toHaveBeenCalledWith(row.provenance.frameManifest[0].path);
  readFrame.mockResolvedValueOnce(new Uint8Array());
  expect((await call('/review/frames/rest')).status).toBe(422);
});
it('rehydrates anchored requests after restart, deduplicates retries and fences person-only dispositions', async () => {
  const { call, admit, restart } = await setup();
  const send = (body: unknown) => call('/review/requests', body);
  expect((await send({ ...request, reviewId: 'foreign' })).status).toBe(400);
  expect((await send({ ...request, notes: [{ findingId: 'other', text: 'no' }] })).status).toBe(422);
  const result = await (await send(request)).json();
  expect(result).toMatchObject({ revision: 3, request: { delivery: 'sent', requestedAt: expect.any(Number) } });
  restart();
  expect(await (await send(request)).json()).toEqual(result);
  expect(admit).toHaveBeenCalledTimes(1);
  const update = (reviewRevision: number, status: string) =>
    call('/review/dispositions', { reviewRevision, status, findingId: 'f' });
  expect((await update(3, 'addressed')).status).toBe(400);
  expect((await update(1, 'confirm')).status).toBe(409);
  expect(await (await update(3, 'confirm')).json()).toEqual({ status: 'addressed-confirmed', revision: 4 });
  expect(await (await update(4, 'reopen')).json()).toEqual({ status: 'open', revision: 5 });
  restart();
  const detail = await (await call('/review')).json();
  expect(detail).toMatchObject({ revision: 5, dispositions: expect.arrayContaining([result.request]) });
  const list = await (await call('')).json();
  expect(list).toEqual({ sessionId: 'session', items: [detail] });
  const schema = apiContracts.http.find((route) => route.id === 'story-review.list')!.responses['200'].schema!;
  expect(Check(schema, list)).toBe(true);
});
it('publishes compact revisions and binds rule proposals to stored evidence', async () => {
  const { session, call, build, row } = await setup();
  const publish = vi.fn();
  const stop = subscribeStoryReviews(session, publish);
  const body = { ...request, kind: 'propose-rule' };
  expect((await call('/review/requests', { ...body, frameIds: ['foreign'] })).status).toBe(400);
  expect((await call('/review/requests', body)).status).toBe(200);
  expect(build).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      reviewIds: ['review'],
      frameIds: ['rest'],
      findingIds: ['f'],
      projectPath: row.provenance.renderHostPath,
    }),
  );
  await session.state.flush();
  stop();
  expect(publish).toHaveBeenCalledTimes(1);
  expect(Check(StoryRevision, publish.mock.calls[0][0])).toBe(true);
  expect(Check(StoryRevision, { ...publish.mock.calls[0][0], data: 'png' })).toBe(false);
});
it('relays target changes without frame data, isolates checkouts and releases subscriptions', async () => {
  const { session, row, call } = await setup();
  const publish = vi.fn();
  const stop = vi.fn();
  const subscribe = vi.fn(() => stop);
  const channel = createStoryReviewChannel().start({
    directEvents: { subscribe },
    publish,
  } as unknown as PoHubChannelHost);
  channel.sessionAdded!({ sessionId: 'session' } as PoHubSessionScope);
  expect(subscribe).toHaveBeenCalledWith('style_review', 'session', expect.any(Function));
  const relay = vi.mocked(subscribe).mock.calls[0] as unknown as [string, string, (payload: unknown) => void];
  const unsubscribe = subscribeStoryReviews(session, relay[2]);
  const target = {
    requestRevisionId: '1'.repeat(64),
    conflictKey: 'story',
    submissionNonce: 'n',
    reportDigest: 'd',
    artifactId: row.artifactId,
    provenance: row.provenance,
    state: 'approved' as const,
    approvalId: 'card',
  };
  await session.state.saveTarget(target);
  await session.state.put({
    ...row,
    reviewId: 'other',
    artifactId: 'other',
    provenance: { ...row.provenance, checkoutRoot: session.root + '-other' },
  });
  await session.state.flush();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  expect((await session.state.targets())[0].state).toBe('approved');
  expect(publish).toHaveBeenCalledExactlyOnceWith(
    'session',
    expect.objectContaining({ targetApprovalStatus: 'pending', reviewId: 'review' }),
  );
  relay[2]({ ...publish.mock.calls[0][1], data: 'base64' });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(await (await call('/review')).json()).toMatchObject({ approvalId: 'card', targetApprovalStatus: 'pending' });
  await session.state.flush();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  await session.state.saveTarget(target);
  expect(await (await call('')).json()).toMatchObject({ items: [{ targetApprovalStatus: 'pending' }] });
  expect((await session.state.targets())[0].state).toBe('pending');
  unsubscribe();
  channel.sessionRemoved!('session');
  channel.close();
  expect(stop).toHaveBeenCalledTimes(1);
});

it('reconciles approvals on session tree changes and removes the hook on disposal', async () => {
  const { root, files } = await fixture();
  const hooks = new Map<string, (event?: { status?: string }) => Promise<void>>();
  const host = {
    registerHook({ event, handle }: { event: string; handle: (event?: { status?: string }) => Promise<void> }) {
      hooks.set(event, handle);
      return { dispose: () => hooks.delete(event) };
    },
  };
  let withdraw: () => void = () => {};
  const scope = {
    resolve: () => undefined,
    follow: (contract: unknown, attach: (value: typeof host) => () => void) => {
      if (contract === PO_APPROVAL_CONTRACT) withdraw = attach(host);
      return contract === STYLE_SYSTEM_HEADLESS_HOST ? attach(host) : () => {};
    },
  } as unknown as Parameters<typeof createReviewSession>[0]['scope'];
  const session = createReviewSession({
    scope,
    owner: host as unknown as Parameters<typeof createReviewSession>[0]['owner'],
    fs: files,
    path,
    root,
    sessionId: 'session',
    home: root,
    environment: {},
    signal: new AbortController().signal,
    renders: new RenderImagesStore({ fs: files, path, sessionId: 'session', temporaryDirectory: root }),
    measure: vi.fn(),
    rubric: createStoryReviewRubric(),
  });
  if (!('target' in session)) throw new Error('Expected review session');
  const reconcile = vi.spyOn(session.target, 'reconcile').mockResolvedValue([]);
  await Promise.resolve();
  expect(reconcile).toHaveBeenCalledOnce();
  withdraw();
  await Promise.resolve();
  expect(reconcile).toHaveBeenCalledTimes(2);
  await hooks.get('session_tree')!({ status: 'started' });
  expect(reconcile).toHaveBeenCalledTimes(2);
  await hooks.get('session_tree')!({ status: 'completed' });
  expect(reconcile).toHaveBeenCalledTimes(3);
  await hooks.get('session_tree')!({ status: 'aborted' });
  expect(reconcile).toHaveBeenCalledTimes(4);
  await hooks.get('session_tree')!({ status: 'failed' });
  expect(reconcile).toHaveBeenCalledTimes(5);
  await hooks.get('session_tree')!();
  expect(reconcile).toHaveBeenCalledTimes(6);
  await session.dispose();
  expect(hooks.has('session_tree')).toBe(false);
});
