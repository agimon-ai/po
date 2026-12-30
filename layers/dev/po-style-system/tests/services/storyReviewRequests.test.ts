import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

import type { StoryReview } from '../../src/services/storyReview/type';
import { createStoryReviewRequests } from '../../src/services/storyReviewRequests';
import { createStoryReviewState } from '../../src/services/storyReviewState';
import { createStoryRuleProposal } from '../../src/services/storyRuleProposal';
import { fixture } from './storyReviewFixture';

const request = {
  reviewId: 'review',
  reviewRevision: 1,
  kind: 'fix',
  requestId: 'mobile',
  findingIds: ['one'],
  notes: [{ findingId: 'one', text: 'Check <focus>' }],
};
const address = {
  reviewId: 'review',
  reviewRevision: 3,
  findingId: 'one',
  status: 'addressed',
  replacementArtifactId: 'after',
  replacementFrameId: 'rest',
};
async function setup() {
  const { root, files, review, png } = await fixture();
  const open = () =>
    createStoryReviewState<StoryReview>({ fs: files, path, sessionId: 'session', piAgentDirectory: root });
  const state = open();
  const target = { elementRef: 'a', selector: 'button', role: 'button', accessibleName: 'Save' };
  const frame = {
    ...review.provenance.frameManifest[0],
    stepDescriptor: { stepId: 'rest', action: 'hover', interactionPlanDigest: 'plan', targetElementRef: 'a' },
    stepOutcome: 'captured',
    targetIdentity: target,
    descriptors: [target],
  };
  const evaluation = {
    frameId: 'rest',
    ruleId: 'contrast',
    interactionState: 'hover',
    stepId: 'rest',
    targetElementRef: 'a',
  };
  const row: StoryReview = {
    ...review,
    revision: 1,
    capturedAt: 1,
    attempts: [],
    humanApproval: 'not-granted',
    dispositions: [],
    effectiveRuleDigests: { contrast: 'digest' },
    provenance: {
      ...review.provenance,
      interactionCoverage: 'captured',
      renderHostPath: 'app',
      frameManifest: [frame],
    },
    findings: ['one', 'two'].map((findingId) => ({
      findingId,
      frameId: 'rest',
      ruleId: 'contrast',
      message: 'contrast',
      expected: 'Increase contrast',
      severity: 'warn',
      phase: 'after',
    })),
    evaluations: [{ ...evaluation, outcome: 'fail' }],
  };
  const after: StoryReview = {
    ...row,
    reviewId: 'next',
    artifactId: 'after',
    capturedAt: 2,
    findings: [],
    evaluations: [{ ...evaluation, outcome: 'pass' }],
  };
  await state.put(row);
  const admit = vi.fn(async (_text: string, _id: string) => {}),
    guard = vi.fn(async () => {}),
    build = vi.fn();
  const options = {
    root,
    state,
    admit,
    guard,
    proposal: { build },
    current: async () => true,
    readFrame: async () => png,
  };
  return {
    files,
    state,
    open,
    admit,
    guard,
    build,
    after,
    row,
    frame,
    target,
    options,
    service: createStoryReviewRequests(options),
  };
}
it('fences concurrent edits and deduplicates explicit retries across restart, guarding every admission', async () => {
  const { service, admit, guard, options, open, row, state } = await setup();
  const changed = vi.fn();
  const stop = state.subscribe(changed);
  guard.mockRejectedValueOnce(new Error('revoked'));
  const first = await service.request(request);
  expect(first.request.delivery).toBe('failed');
  expect(admit).not.toHaveBeenCalled();
  expect(changed).toHaveBeenCalledTimes(2);
  stop();
  await expect(state.put({ ...row, revision: 2 })).rejects.toMatchObject({ status: 409 });
  admit.mockRejectedValueOnce(new Error('offline'));
  expect((await service.request(request)).request.delivery).toBe('failed');
  const restored = createStoryReviewRequests({ ...options, state: open() });
  const results = await Promise.all([restored.request(request), restored.request(request)]);
  expect(results[0]).toEqual(results[1]);
  expect(results[0].request).toMatchObject({
    delivery: 'sent',
    requestedAt: first.request.requestedAt,
    notes: request.notes,
  });
  expect(admit).toHaveBeenCalledTimes(2);
  expect(admit.mock.calls[0][1]).toEqual(admit.mock.calls[1][1]);
  expect(guard).toHaveBeenCalledTimes(3);
  await expect(restored.request({ ...request, notes: [] })).rejects.toMatchObject({ status: 409 });
  await expect(restored.request({ ...request, requestId: 'other' })).rejects.toMatchObject({ status: 409 });
});
it('binds notes and proposal to stored evidence and project, never client assertions', async () => {
  const { service, build, admit, options } = await setup();
  await expect(service.request({ ...request, notes: [{ findingId: 'two', text: 'wrong' }] })).rejects.toMatchObject({
    status: 422,
  });
  await expect(service.request({ ...request, projectPath: 'sibling' })).rejects.toMatchObject({ status: 400 });
  await expect(createStoryReviewRequests({ ...options, root: 'foreign' }).request(request)).rejects.toMatchObject({
    status: 404,
  });
  build.mockResolvedValue({ input: { proposalId: 'proposal' } });
  await service.request({ ...request, kind: 'propose-rule' });
  expect(build).toHaveBeenCalledWith(
    expect.objectContaining({
      projectPath: 'app',
      findingIds: ['one'],
      reviewIds: ['review'],
      frameIds: ['rest'],
      rule: expect.objectContaining({ rule: 'Increase contrast' }),
    }),
  );
  expect(await service.lookup('proposal')).toEqual({ proposalId: 'proposal' });
  expect(admit).not.toHaveBeenCalled();
});
it('verifies a clean pass from durable evidence without closing sibling findings', async () => {
  const { service, state, after, open } = await setup();
  await service.request({ ...request, findingIds: ['one', 'two'] });
  await state.put(after);
  expect(await service.disposition(address)).toEqual({ revision: 4, status: 'addressed-verified' });
  const row = (await open().list()).find((item) => item.reviewId === 'review')!;
  expect(row.dispositions.at(-1)).toMatchObject({
    findingId: 'one',
    beforeDigest: expect.any(String),
    afterDigest: expect.any(String),
  });
  expect(row.dispositions.findLast((d) => d.findingId === 'two')?.status).toBe('requested');
});
it('rejects stale, contradictory, incomplete, ambiguous, sibling and rubric-drift replacements', async () => {
  const { service, state, after, row, frame, target } = await setup();
  await service.request(request);
  let revision = 0;
  const reject = async (change: Partial<StoryReview>, message = 'unverified-replacement') => {
    await state.put({ ...after, ...change, revision: ++revision });
    await expect(service.disposition(address)).rejects.toMatchObject({ status: 422, message });
  };
  await reject({ capturedAt: 1 });
  await reject({ evaluations: [] });
  await reject({ findings: row.findings });
  await reject({ effectiveRuleDigests: { contrast: 'different' } }, 'rubric-definition-changed');
  await reject({ provenance: { ...after.provenance, renderHostPath: 'sibling' } });
  await reject({ provenance: { ...after.provenance, incompleteEvidence: ['blocked font'] } });
  await reject(
    { provenance: { ...after.provenance, frameManifest: [{ ...frame, descriptors: [target, target] }] } },
    'ambiguous-replacement-target',
  );
});
it('separates person confirmation and reopening from reasoned assistant dispositions', async () => {
  const { service } = await setup();
  await service.request(request);
  const confirm = { reviewId: 'review', reviewRevision: 3, findingId: 'one', status: 'confirm' };
  await expect(service.disposition(confirm)).rejects.toMatchObject({ status: 422 });
  await expect(service.disposition({ ...confirm, status: 'blocked' })).rejects.toMatchObject({ status: 422 });
  expect(await service.person(confirm)).toEqual({ revision: 4, status: 'addressed-confirmed' });
  await expect(service.person({ ...confirm, status: 'reopen' })).rejects.toMatchObject({ status: 409 });
  expect(await service.person({ ...confirm, status: 'reopen', reviewRevision: 4 })).toEqual({
    revision: 5,
    status: 'open',
  });
  await service.request({ ...request, requestId: 'retry', reviewRevision: 5 });
  expect(
    await service.disposition({ ...confirm, status: 'blocked', reviewRevision: 7, reason: 'missing asset' }),
  ).toEqual({ revision: 8, status: 'blocked' });
});
it('binds the human-gated proposal policy to a persisted proposal after restart without writing configuration', async () => {
  const { files, options, open } = await setup();
  const { root } = options;
  const config = 'style-system.config.yaml';
  await mkdir(path.join(root, 'app'));
  await writeFile(
    path.join(root, config),
    ['root: true', 'presets:', '  web:', '    type: tailwind', ''].join(String.fromCharCode(10)),
  );
  const file = path.join(root, 'app', config);
  const before = ['extends: web', 'subsystem:', '  id: checkout', ''].join(String.fromCharCode(10));
  await writeFile(file, before);
  const proposal = createStoryRuleProposal({
    fs: files,
    path,
    checkoutRoot: root,
    lookup: async (id) => createStoryReviewRequests({ ...options, state: open() }).lookup(id),
  });
  const service = createStoryReviewRequests({ ...options, proposal });
  const result = await service.request({ ...request, kind: 'propose-rule' });
  const input = result.request.proposal!.input;
  expect(input).toMatchObject({ targetPath: 'app/' + config, supportingFindingIds: ['one'] });
  expect(await proposal.policy.resolve!([input])).toEqual([input]);
  expect(await readFile(file, 'utf8')).toBe(before);
});
it('accepts unique equivalent geometry but fences a replacement changed during verification', async () => {
  const { service, options, state, frame, target, after } = await setup();
  await service.request(request);
  const equivalent = { ...target, elementRef: 'new' };
  const changed = {
    ...after,
    provenance: {
      ...after.provenance,
      frameManifest: [
        {
          ...frame,
          stepDescriptor: { ...frame.stepDescriptor, targetElementRef: 'new' },
          targetIdentity: equivalent,
          descriptors: [equivalent],
        },
      ],
    },
    evaluations: [{ ...after.evaluations[0], targetElementRef: 'new' }],
  };
  await state.put(changed);
  const concurrent = createStoryReviewRequests({
    ...options,
    current: async () => {
      await state.put({ ...changed, revision: 2 });
      return true;
    },
  });
  await expect(concurrent.disposition(address)).rejects.toMatchObject({ status: 409 });
  expect(await service.disposition(address)).toMatchObject({ status: 'addressed-verified' });
});
