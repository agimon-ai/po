import { beforeEach, expect, it, vi } from 'vitest';

import {
  openStoryReview,
  closeStoryReview,
  useReviewTarget,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewOverlay';
import { useReviewSheet } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewSheet';
import type { StoryReviewDetail } from '../../src/types/storyReviewApi';

const hooks = vi.hoisted(() => ({ cursor: 0, values: [] as unknown[] }));
vi.mock('react', () => ({
  useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
  useEffect: (effect: () => void) => effect(),
  useRef: (value: unknown) => (hooks.values[hooks.cursor++] ??= { current: value }),
  useState: (value: unknown) => {
    const i = hooks.cursor++;
    if (!(i in hooks.values)) hooks.values[i] = typeof value === 'function' ? value() : value;
    return [
      hooks.values[i],
      (v: unknown) => {
        hooks.values[i] = v;
      },
    ];
  },
}));
const api = {
  readStoryFrame: vi.fn(),
  requestStoryReview: vi.fn(),
  disposeStoryFinding: vi.fn(),
  rerunStoryReview: vi.fn(),
};
const refresh = vi.fn(async () => {});
const target = { sessionId: 'host/session', reviewId: 'review', frameId: 'focus' };
const row: StoryReviewDetail = {
  reviewId: 'review',
  revision: 3,
  status: 'completed',
  artifactId: 'saved',
  targetApprovalStatus: 'none',
  stale: false,
  capturedAt: 100,
  humanApproval: 'not-granted',
  evaluations: [],
  dispositions: [],
  findingCounts: { warn: 2, error: 0, human: 0 },
  findings: ['pressed', 'focus'].map((frameId) => ({
    frameId,
    findingId: 'finding-' + frameId,
    message: frameId,
    ruleId: 'rule',
    phase: 'after',
    severity: 'warn',
    bbox: [0.25, 0.5, 0.25, 0.25],
  })),
  provenance: {
    componentTitle: 'Card',
    storyExport: 'Default',
    storyPath: 'Card.stories.tsx',
    sourceProjectPath: '.',
    renderHostPath: '.',
    platform: 'native-rnw',
    resolvedColorScheme: 'dark',
    viewport: { width: 390, height: 800 },
    fixtureArgsDigest: 'args',
    renderContextFingerprint: 'context',
    capturePolicy: 'saved',
    interactionCoverage: [],
    incompleteEvidence: [],
    frameManifest: ['rest', 'focus', 'pressed'].map((frameId) => ({ frameId, path: frameId, sha256: frameId })),
  },
};
function render(overrides: Partial<StoryReviewDetail> = {}, host: Parameters<typeof useReviewSheet>[4] = {}) {
  hooks.cursor = 0;
  return useReviewSheet(api, target, { ...row, ...overrides }, refresh, host, (_, fallback) => fallback);
}
beforeEach(() => {
  hooks.values = [];
  closeStoryReview();
  vi.clearAllMocks();
  api.readStoryFrame.mockResolvedValue({ ok: true, data: 'frame' });
});
it('opens only for the owning session and maps the saved frame to normalized pins, not the finding index', () => {
  openStoryReview('host/session', 'review', 'focus');
  expect(useReviewTarget('other/session')).toBeUndefined();
  expect(useReviewTarget('host/session')).toEqual(target);
  const model = render();
  expect(model.metadata).toContain('Not verified on physical iOS');
  expect(model.pins).toEqual([
    { index: 1, message: 'focus', style: { left: '25%', top: '50%', width: '25%', height: '25%' } },
  ]);
  model.select(0);
  expect(render().frame).toBe(2);
  expect(api.readStoryFrame).toHaveBeenLastCalledWith('host/session', 'review', 'pressed');
  render().setFrame(0);
  expect(render().pins).toEqual([]);
  expect(render().index).toBe(-1);
});
it('anchors notes, coalesces taps and preserves the retry key and draft across a 409 refresh', async () => {
  api.requestStoryReview.mockResolvedValue({ ok: false, status: 409, error: 'stale' });
  render().updateNote('  focus ring  ');
  render().select(0);
  render().updateNote('excluded');
  const first = render();
  await Promise.all([first.run?.('fix'), first.run?.('fix')]);
  expect(api.requestStoryReview).toHaveBeenCalledTimes(1);
  const body = api.requestStoryReview.mock.calls[0]![1];
  expect(body).toEqual({
    kind: 'fix',
    requestId: expect.any(String),
    reviewId: 'review',
    reviewRevision: 3,
    findingIds: ['finding-focus'],
    notes: [{ findingId: 'finding-focus', text: 'focus ring' }],
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(render().status).toContain('409');
  await render().run?.('fix');
  expect(api.requestStoryReview).toHaveBeenLastCalledWith('host/session', body);
  render().select(1);
  expect(render({ revision: 4 }).note).toBe('  focus ring  ');
});
it('retries the original saved request after a lost delivery without creating a new one', async () => {
  const original = {
    kind: 'fix',
    requestId: 'existing',
    reviewId: 'review',
    reviewRevision: 1,
    findingIds: ['finding-focus'],
    notes: [{ findingId: 'finding-focus', text: 'saved' }],
  };
  const model = render({
    dispositions: [
      { ...original, delivery: 'pending' },
      { findingId: 'finding-focus', requestId: 'existing', status: 'requested' },
    ],
  });
  expect(model.note).toBe('saved');
  api.requestStoryReview.mockResolvedValue({ ok: true, data: { request: { delivery: 'sent' } } });
  await model.run?.('fix');
  expect(api.requestStoryReview).toHaveBeenCalledWith('host/session', original);
});
it('does not mark a rejected disposition as addressed; comparison requires verified replacement evidence', async () => {
  const requested = {
    dispositions: [
      { requestId: 'r', delivery: 'sent' },
      { findingId: 'finding-focus', requestId: 'r', status: 'requested' },
    ],
  };
  api.disposeStoryFinding.mockResolvedValue({ ok: false, status: 422, error: 'ambiguous' });
  await render(requested).run?.('confirm');
  expect(api.disposeStoryFinding).toHaveBeenCalledWith('host/session', {
    reviewId: 'review',
    reviewRevision: 3,
    findingId: 'finding-focus',
    status: 'confirm',
  });
  expect(render(requested).status).toContain('422');
  expect(render(requested).outcome).toBe('Requested (sent)');
  expect(render(requested).compare).toBeUndefined();
  const verified = {
    dispositions: [
      {
        findingId: 'finding-focus',
        status: 'addressed-verified',
        replacementReviewId: 'new',
        replacementFrameId: 'after',
        afterDigest: 'sha',
      },
    ],
  };
  render(verified).compare?.(true);
  expect(render(verified).pins).toEqual([]);
  expect(api.readStoryFrame).toHaveBeenLastCalledWith('host/session', 'new', 'after');
});
it('keeps advisory results, approval navigation, reruns and rule proposals separate', async () => {
  const passed = {
    ...row,
    findings: [],
    evaluations: [{ ruleId: 'rule', frameId: 'rest', interactionState: 'rest', outcome: 'pass' as const }],
  };
  expect(render(passed).status).toBe('Advisory pass');
  expect(render(passed).approval).toBe('None');
  expect(render({ stale: true }).disabled).toBe(true);
  expect(render({ status: 'uncertain' }).status).toBe('Uncertain');
  expect(render({ targetApprovalStatus: 'approved-applying' }).approval).toContain('recording');
  expect(render({ targetApprovalStatus: 'interrupted-unverified' }).approval).toContain('unverified');
  const openHome = vi.fn();
  render({ targetApprovalStatus: 'pending' }, { openHome }).openApproval?.();
  expect(openHome).toHaveBeenCalledWith({ section: 'approvals', hostId: 'host' });
  api.rerunStoryReview.mockResolvedValue({ ok: true, data: { status: 'queued' } });
  await render().run?.('rerun');
  expect(api.requestStoryReview).not.toHaveBeenCalled();
  api.requestStoryReview.mockResolvedValue({ ok: true, data: { request: { delivery: 'prepared' } } });
  render().toggle();
  await render().run?.('propose-rule');
  expect(api.requestStoryReview).toHaveBeenCalledWith(
    'host/session',
    expect.objectContaining({ kind: 'propose-rule' }),
  );
  expect(render().status).toContain('Human approval required');
});
it('does not write when interactive authorization is lost', async () => {
  const model = render(
    {},
    {
      ownerLiveStatus: { authorization: 'read-only', authGeneration: 'a', connection: 'connected', freshness: 'live' },
    },
  );
  expect(model.disabled).toBe(true);
  await model.run?.('fix');
  await model.run?.('rerun');
  expect(api.requestStoryReview).not.toHaveBeenCalled();
  expect(api.rerunStoryReview).not.toHaveBeenCalled();
});
