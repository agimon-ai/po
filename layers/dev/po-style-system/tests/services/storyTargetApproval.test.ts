import fs from 'node:fs';
import path from 'node:path';

import { createCodemodeRegistry, createCodemodeTools } from '@agimon-ai/po-codemode';
import {
  gateApproval,
  type PoApprovalDecisionStatus,
  type PoApprovalRequest,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { expect, it, vi, onTestFinished } from 'vitest';

import { TargetApprovalStaleError } from '../../src/dataTypes/TargetApprovalStaleError';
import { createStoryTargetApproval, enrichRenderProvenance } from '../../src/services/storyTargetApproval';
import { fixture } from './storyReviewFixture';
async function setup() {
  const { open, files, root, review, png } = await fixture();
  const state = open();
  await state.put(review);
  const operation = { kind: 'codemode' as const, name: 'design.requestTargetApproval' };
  const row: PoApprovalDecisionStatus = {
    approvalId: 'id',
    operation,
    requirement: 'human',
    state: 'pending',
    decidedBy: 'person',
    decidedAt: 32,
    contentDigest: 'digest',
  };
  const submit = vi.fn(async (req: PoApprovalRequest) => {
    expect((await state.targets())[0].requestRevisionId).toBe(req.correlationId);
    Object.assign(row, { correlationId: req.correlationId });
    return { id: 'id' };
  });
  const readPinnedArtifact = vi.fn(async () => png);
  const approval: PoApprovalService = {
    submit,
    registerExecutor: () => () => {},
    decisionStatus: async () => row,
    listDecisions: async (filter) => (filter?.correlationId === row.correlationId ? [row] : []),
    readPinnedArtifact,
  };
  const readFrame = vi.fn(async () => png);
  const resolveApproval = vi.fn((): PoApprovalService | undefined => approval);
  const service = createStoryTargetApproval({
    fs: files,
    path,
    checkoutRoot: root,
    resolveApproval,
    state,
    current: async () => true,
    readFrame,
  });
  const input = {
    artifactId: 'render',
    summary: 'authorize implementation',
    impact: 'remove mockup',
    checkReportPath: 'check.json',
  };
  const gate = (caller: 'child' | 'main' = 'main', background = false) =>
    gateApproval({
      policy: service.policy,
      caller,
      background,
      service: approval,
      operation,
      input,
      arguments: [input],
      argumentFormat: 'positional',
      sessionId: 'session',
      toolCallId: 'call',
    });
  const pins = [
    { path: 'view.png', label: 'Frame 1', snapshotPath: 'pin', sizeBytes: png.length, sha256: sha256(png) },
  ];
  const registry = createCodemodeRegistry();
  registry.register('style-system', {
    name: 'design',
    summary: 'Story target approval',
    declarations: 'declare const design: { requestTargetApproval(input:unknown):Promise<unknown> };',
    access: { caller: 'main', effect: 'write' },
    approval: { requestTargetApproval: service.policy },
    bind: (run) => ({ requestTargetApproval: (resolved: unknown) => service.execute(resolved, run.approvedCall) }),
  });
  const tools = createCodemodeTools({ registry, isolate: () => undefined });
  onTestFinished(() => tools.dispose());
  const replay = async () => {
    const { operation, input, argumentFormat } = submit.mock.calls[0][0];
    return (await tools.runApproved(
      { approvalId: 'id', operation, input, argumentFormat, pinnedSnapshots: pins },
      new AbortController().signal,
      'session',
    )) as { revisionDir: string };
  };
  return {
    approval,
    resolveApproval,
    service,
    pins,
    input,
    row,
    root,
    gate,
    replay,
    submit,
    readPinnedArtifact,
    readFrame,
    review,
    state,
  };
}
it('only publishes verified pins after human decision and never promotes interruption', async () => {
  const { gate, replay, row, service, submit, root } = await setup();
  expect(await gate()).toMatchObject({ pending: true });
  expect(submit.mock.calls[0][0].description).toMatchObject({
    summary: 'Approve visual target baseline only; does NOT authorize implementation or remove mockup',
    evidenceRequired: true,
    artifacts: [{ path: 'view.png' }],
  });
  await expect(replay()).rejects.toThrow(TargetApprovalStaleError);
  expect(fs.existsSync(path.join(root, '.tmp'))).toBe(false);
  Object.assign(row, { state: 'running' });
  expect((await service.reconcile())[0].state).toBe('approved-applying');
  const { revisionDir } = await replay();
  const text = fs.readFileSync(path.join(revisionDir, 'manifest.json'), 'utf8');
  expect(JSON.parse(text)).toMatchObject({ decidedBy: 'person', approvalId: 'id', contentDigest: 'digest' });
  Object.assign(row, { state: 'interrupted' });
  expect((await service.reconcile())[0]).toMatchObject({
    state: 'interrupted-unverified',
    inspection: { manifestFound: true, manifestReadable: true },
  });
  expect(fs.readFileSync(path.join(revisionDir, 'manifest.json'), 'utf8')).toBe(text);
});
it('revalidates approved baselines and marks drift stale', async () => {
  const { gate, replay, row, service, root } = await setup();
  expect(await gate()).toMatchObject({ pending: true });
  Object.assign(row, { state: 'running' });
  await replay();
  Object.assign(row, { state: 'succeeded' });
  expect((await service.reconcile())[0].state).toBe('approved');
  fs.appendFileSync(path.join(root, 'src/View.stories.tsx'), ' ');
  expect((await service.reconcile())[0].state).toBe('stale');
});
it.each(['pin', 'target', 'source', 'report'])('refuses %s drift before writing', async (kind) => {
  const { gate, replay, row, readPinnedArtifact, root } = await setup();
  expect(await gate()).toMatchObject({ pending: true });
  Object.assign(row, { state: 'running' });
  if (kind === 'pin') readPinnedArtifact.mockResolvedValue(new Uint8Array());
  else if (kind === 'report') fs.writeFileSync(path.join(root, 'check.json'), '{}');
  else fs.appendFileSync(path.join(root, kind === 'target' ? 'target.json' : 'src/View.stories.tsx'), ' ');
  await expect(replay()).rejects.toThrow(TargetApprovalStaleError);
  expect(fs.existsSync(path.join(root, '.tmp'))).toBe(false);
});
it('rejects oversized evidence and mismatched render-time identity before submit', async () => {
  const { gate, submit, readFrame, state, review } = await setup();
  readFrame.mockResolvedValue(new Uint8Array(2 * 1024 * 1024 + 1));
  expect(await gate()).toMatchObject({ ok: false, reason: expect.stringContaining('oversized-approval-evidence') });
  await state.put({ ...review, provenance: { ...review.provenance, storyExport: 'Other' } });
  expect(await gate()).toMatchObject({ ok: false });
  expect(submit).not.toHaveBeenCalled();
});
it('rejects delegated requests before touching evidence or submitting', async () => {
  const { gate, submit, readFrame } = await setup();
  expect(await gate('child')).toMatchObject({ code: 'gate/subagent_refused' });
  expect(await gate('main', true)).toMatchObject({ code: 'gate/background_refused' });
  expect(readFrame).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});
it('checks the live target without writing a report when no saved report was supplied', async () => {
  const { input, gate, root, service, row } = await setup();
  Reflect.deleteProperty(input, 'checkReportPath');
  const report = path.join(root, 'check.json');
  fs.unlinkSync(report);
  expect(await gate()).toMatchObject({ pending: true });
  expect(fs.existsSync(report)).toBe(false);
  for (const [state, expected] of [
    ['pending', 'pending'],
    ['approved', 'approved-applying'],
    ['denied', 'denied'],
    ['withdrawn', 'cancelled'],
    ['failed', 'failed'],
  ]) {
    Object.assign(row, { state });
    expect((await service.reconcile())[0].state).toBe(expected);
  }
});
it.each(['extra', 'reordered'])('refuses %s snapshots before publication', async (kind) => {
  const { gate, replay, row, pins, state, review, root } = await setup();
  const frame = review.provenance.frameManifest[0];
  await state.put({
    ...review,
    provenance: {
      ...review.provenance,
      frameManifest: [frame, { ...frame, frameId: 'hover', path: 'artifact:hover.png' }],
    },
  });
  expect(await gate()).toMatchObject({ pending: true });
  Object.assign(row, { state: 'running' });
  pins.push({ ...pins[0], path: 'hover.png', label: 'Frame 2' });
  if (kind === 'extra') pins.push({ ...pins[0], path: 'extra.png' });
  else pins.reverse();
  await expect(replay()).rejects.toThrow(TargetApprovalStaleError);
  expect(fs.existsSync(path.join(root, '.tmp'))).toBe(false);
});
it('only inspects partial evidence after interruption before the manifest', async () => {
  const { gate, service, row, state, root, readPinnedArtifact } = await setup();
  expect(await gate()).toMatchObject({ pending: true });
  const revision = (await state.targets())[0];
  const dir = path.join(root, '.tmp/design/app/View/approved/id-' + revision.requestRevisionId.slice(0, 12));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '0.png'), 'partial');
  Object.assign(row, { state: 'interrupted' });
  expect((await service.reconcile())[0]).toMatchObject({
    state: 'interrupted-unverified',
    inspection: {
      revisionDirExists: true,
      manifestFound: false,
      manifestReadable: false,
      priorVerifiedBaselineUntouched: true,
    },
  });
  expect(fs.readdirSync(dir)).toEqual(['0.png']);
  expect(readPinnedArtifact).not.toHaveBeenCalled();
});
it('captures normalized target inputs and retains extra dependency fingerprints independent of readiness', async () => {
  const { root, files, review } = await fixture();
  const manifest = path.join(root, 'target.json');
  const original = { ...review.provenance, fileDigests: { 'theme.ts': sha256('theme') } };
  const before = await enrichRenderProvenance(files, original, manifest, new AbortController().signal, path);
  expect(before).toMatchObject({
    targetManifestPath: 'target.json',
    sourceRoots: ['src'],
    fileDigests: { ...review.provenance.fileDigests, ...original.fileDigests },
  });
  fs.writeFileSync(path.join(root, 'src/style.css'), '@import "https://example.invalid/theme.css";');
  const after = await enrichRenderProvenance(files, original, manifest, new AbortController().signal, path);
  expect(after.fileDigests?.['src/style.css']).not.toBe(before.fileDigests?.['src/style.css']);
  await expect(
    enrichRenderProvenance(files, { ...original, storyExport: 'Other' }, manifest, new AbortController().signal, path),
  ).rejects.toThrow(TargetApprovalStaleError);
});

it('uses the live provider and rejects withdrawal during publication', async () => {
  const { gate, service, row, approval, resolveApproval, replay, root, readPinnedArtifact } = await setup();
  await gate();
  expect((await service.reconcile())[0].state).toBe('pending');
  resolveApproval.mockReturnValue(undefined);
  expect((await service.reconcile())[0].state).toBe('stale');
  resolveApproval.mockReturnValue({ ...approval, decisionStatus: async () => ({ ...row, state: 'withdrawn' }) });
  expect((await service.reconcile())[0].state).toBe('cancelled');
  resolveApproval.mockReturnValue(approval);
  Object.assign(row, { state: 'running' });
  const read = readPinnedArtifact.getMockImplementation()!;
  readPinnedArtifact.mockImplementationOnce(() => {
    resolveApproval.mockReturnValue(undefined);
    return read();
  });
  await expect(replay()).rejects.toThrow(TargetApprovalStaleError);
  expect(fs.existsSync(path.join(root, '.tmp'))).toBe(false);
});

it('does not publish a decision returned after its provider was replaced', async () => {
  const { service, gate, resolveApproval, approval, state, row } = await setup();
  await gate();
  resolveApproval.mockReturnValue({
    ...approval,
    decisionStatus: async () => {
      resolveApproval.mockReturnValue(approval);
      return { ...row, state: 'denied' };
    },
  });
  await expect(service.reconcile()).rejects.toThrow(TargetApprovalStaleError);
  expect((await state.targets())[0].state).toBe('none');
  expect((await service.reconcile())[0].state).toBe('pending');
});
