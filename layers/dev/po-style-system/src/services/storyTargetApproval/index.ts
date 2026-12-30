import type { PoApprovalDecisionStatus, PoApprovalPolicy, PoApprovedCall } from '@agimon-ai/po-core/approval';
import {
  BACKGROUND_CONTEXT as context,
  createSerialRunner,
  getOrThrow,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { TargetApprovalStaleError } from '../../dataTypes/TargetApprovalStaleError';
import type { RenderProvenance } from '../../types/renderProvenance';
import { readDesignTarget } from '../designCheck';
import {
  admitDesignPath,
  createCheckOperations,
  createDesignCheckFiles,
  designRecord,
  designString,
} from '../designOperations/shared';
import type { StyleSystemPath } from '../stylePath';
import type { TargetApprovalOptions, TargetRequest } from './type';

const operationName = 'design.requestTargetApproval';
const impact = 'Approve visual target baseline only; does NOT authorize implementation or remove mockup';
function requireCurrent(value: unknown): asserts value {
  if (!value) throw new TargetApprovalStaleError();
}
const digest = (value: unknown) => sha256(JSON.stringify(value));
const artifactPath = (value: string) => value.replace(/^artifact:/, '');
function requestOf({
  artifactId,
  reportPath,
  conflictKey,
  provenance,
  reportDigest,
  submissionNonce,
}: Omit<TargetRequest, 'requestRevisionId'>): TargetRequest {
  const body = { artifactId, reportPath, conflictKey, provenance, reportDigest, submissionNonce };
  return { ...body, requestRevisionId: digest(body) };
}
function verifyPng(bytes: Uint8Array | undefined, hash: string): asserts bytes is Uint8Array {
  if (bytes && bytes.length > 2 * 1024 * 1024) throw new Error('oversized-approval-evidence');
  requireCurrent(bytes && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n) && sha256(bytes) === hash);
}
const segment = (value: string) => value.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80) || 'story';
function directoryParts(request: TargetRequest, approvalId: string) {
  requireCurrent(/^[A-Za-z0-9_-]+$/.test(approvalId));
  const p = request.provenance;
  return [
    '.tmp',
    'design',
    segment(p.renderHostPath === '.' ? 'app' : p.renderHostPath),
    segment(p.componentTitle),
    'approved',
    approvalId + '-' + request.requestRevisionId.slice(0, 12),
  ];
}
function manifest(request: TargetRequest, decision: PoApprovalDecisionStatus) {
  const { approvalId, decidedAt, decidedBy, contentDigest } = decision;
  requireCurrent(decidedBy && decidedAt !== undefined && contentDigest);
  return JSON.stringify({
    ...requestOf(request),
    approvalId,
    decidedAt,
    decidedBy,
    contentDigest,
    images: request.provenance.frameManifest.map((f, i) => ({
      frameId: f.frameId,
      path: i + '.png',
      sha256: f.sha256,
    })),
  });
}

async function snapshot(
  fs: FileSystem,
  path: StyleSystemPath,
  p: RenderProvenance,
  targetInput: string,
  signal: AbortSignal,
  reportPath?: string,
) {
  const { checkoutRoot } = p;
  const options = { fs, path, workspaceRoot: checkoutRoot, cwd: checkoutRoot };
  const files = createDesignCheckFiles(fs, signal);
  const operations = createCheckOperations(options);
  const admit = (input: string) => admitDesignPath(options, input, 'Story target', signal);
  const targetPath = await admit(targetInput);
  const targetManifestDigest = sha256(await files.readFile(targetPath));
  const target = await readDesignTarget(targetPath, files);
  // Verify saved reports against a fresh check. Without a saved report,
  // run the same read-only check now and pin its digest for replay.
  const result = reportPath ? await operations.verify({ reportPath }, signal) : undefined;
  const report = result?.report ?? (await operations.check({ targetPath }, signal));
  requireCurrent(
    result?.current !== false &&
      report.target.storyPath === p.storyPath &&
      report.target.appPath === p.renderHostPath &&
      report.target.storyExport === p.storyExport,
  );
  requireCurrent(
    (await admit(target.appPath)) === path.resolve(checkoutRoot, p.renderHostPath) &&
      (await admit(target.storyPath)) === path.resolve(checkoutRoot, p.storyPath),
  );
  requireCurrent(digest({ ...target, appPath: p.renderHostPath, storyPath: p.storyPath }) === digest(report.target));
  const relative = async (input: string) =>
    path
      .relative(checkoutRoot, await admit(input))
      .split(path.sep)
      .join('/') || '.';
  const normalize = (values?: readonly string[]) => Promise.all((values ?? []).map(relative));
  const fileDigests = { ...p.fileDigests };
  for (const entry of report.fingerprints) fileDigests[entry.path] = entry.sha256;
  const evidence = {
    targetManifestPath: await relative(targetPath),
    targetManifestDigest,
    sourceRoots: await normalize(target.sourceRoots),
    styleFiles: await normalize(target.styleFiles),
    principleDocuments: await normalize(target.principleDocuments),
    fileDigests,
  };
  requireCurrent(sha256(await files.readFile(targetPath)) === targetManifestDigest);
  return { evidence, report };
}

/** Capture does not require readiness. The caller compares snapshots across the render. */
export async function enrichRenderProvenance(
  fs: FileSystem,
  provenance: RenderProvenance,
  targetPath: string,
  signal: AbortSignal,
  path: StyleSystemPath,
): Promise<RenderProvenance> {
  const { evidence } = await snapshot(fs, path, provenance, targetPath, signal);
  return { ...provenance, ...evidence };
}

export function createStoryTargetApproval({
  fs,
  path,
  state,
  resolveApproval,
  checkoutRoot,
  current,
  readFrame,
}: TargetApprovalOptions) {
  const signal = new AbortController().signal;
  const options = { fs, path, workspaceRoot: checkoutRoot, cwd: checkoutRoot };
  const files = createDesignCheckFiles(fs, signal);
  const admit = (input: string) => admitDesignPath(options, input, 'Story target', signal);
  async function verify(p: RenderProvenance, reportPath?: string) {
    requireCurrent(
      p.checkoutRoot === checkoutRoot &&
        (await files.realpath(checkoutRoot)) === checkoutRoot &&
        p.targetManifestPath &&
        p.fileDigests &&
        p.fixtureArgsDigest &&
        p.renderContextFingerprint &&
        p.platform &&
        p.toolingVersions &&
        Object.keys(p.toolingVersions).length,
    );
    const { report, evidence } = await snapshot(fs, path, p, p.targetManifestPath, signal, reportPath);
    requireCurrent(report.status === 'ready' && evidence.targetManifestDigest === p.targetManifestDigest);
    for (const key of ['sourceRoots', 'styleFiles', 'principleDocuments'] as const)
      requireCurrent(digest(evidence[key]) === digest(p[key] ?? []));
    for (const entry of report.fingerprints) requireCurrent(p.fileDigests[entry.path] === entry.sha256);
    for (const [input, hash] of Object.entries(p.fileDigests))
      requireCurrent(sha256(await files.readFile(await admit(input))) === hash);
    requireCurrent(await current(p));
    return digest(report);
  }
  const policy: PoApprovalPolicy = {
    requirement: 'human',
    async resolve([input, ...extra]) {
      if (extra.length) throw new Error('Expected one Story approval request.');
      const fields = designRecord(input, ['artifactId', 'summary', 'impact', 'checkReportPath']);
      const artifactId = designString(fields, 'artifactId')!;
      const reportPath = designString(fields, 'checkReportPath', true);
      const p = (await state.list()).find(
        (r) => r.artifactId === artifactId && r.provenance.checkoutRoot === checkoutRoot,
      )?.provenance;
      requireCurrent(p && p.frameManifest.length > 0 && p.frameManifest.length <= 8);
      requireCurrent(new Set(p.frameManifest.map((frame) => frame.frameId)).size === p.frameManifest.length);
      const reportDigest = await verify(p, reportPath);
      for (const frame of p.frameManifest) verifyPng(await readFrame(frame.path), frame.sha256);
      const conflictKey =
        'story-target:' + sha256(checkoutRoot) + ':' + p.renderHostPath + ':' + p.storyPath + '#' + p.storyExport;
      const request = requestOf({
        artifactId,
        provenance: p,
        reportPath,
        reportDigest,
        conflictKey,
        submissionNonce: crypto.randomUUID(),
      });
      await state.saveTarget({ ...request, state: 'none' });
      return [request];
    },
    conflictKey: (input) => (input as TargetRequest).conflictKey,
    correlationId: (input) => (input as TargetRequest).requestRevisionId,
    describe(input) {
      const { provenance: p, requestRevisionId, reportDigest } = input as TargetRequest;
      return {
        source: 'Story review',
        title: 'Approve visual target baseline',
        summary: impact,
        evidenceRequired: true,
        details: [
          { label: 'Revision', value: requestRevisionId },
          { label: 'Story', value: p.storyPath + '#' + p.storyExport },
          { label: 'Render host', value: p.renderHostPath },
          { label: 'Appearance', value: p.resolvedColorScheme + ' ' + p.viewport.width + 'x' + p.viewport.height },
          { label: 'Design check SHA-256', value: reportDigest },
          ...[0, 4]
            .filter((i) => i < p.frameManifest.length)
            .map((i) => ({
              label: 'PNG SHA-256 from frame ' + (i + 1),
              value: p.frameManifest
                .slice(i, i + 4)
                .map((f) => f.sha256)
                .join(' '),
            })),
        ],
        artifacts: p.frameManifest.map((frame, i) => ({ path: artifactPath(frame.path), label: 'Frame ' + (i + 1) })),
      };
    },
  };
  async function decisionFor(request: TargetRequest, approval: ReturnType<typeof resolveApproval>) {
    if (!approval) return;
    const rows = await approval.listDecisions?.({
      operationKind: 'codemode',
      operationName,
      correlationId: request.requestRevisionId,
    });
    if (rows?.length !== 1 || approval !== resolveApproval()) return;
    const row = await approval.decisionStatus?.(rows[0].approvalId);
    if (
      row?.approvalId === rows[0].approvalId &&
      row.correlationId === request.requestRevisionId &&
      row.operation.kind === 'codemode' &&
      row.operation.name === operationName
    )
      return row;
    return undefined;
  }
  async function directory(request: TargetRequest, approvalId: string, create: boolean) {
    const parts = directoryParts(request, approvalId);
    let dir = checkoutRoot;
    requireCurrent(request.provenance.checkoutRoot === checkoutRoot && (await files.realpath(dir)) === dir);
    for (const [index, part] of parts.entries()) {
      dir = path.join(dir, part);
      const info = await fs.fileInfo(dir, context);
      if (!info.ok && info.error.code === 'not_found') {
        if (!create) return;
        getOrThrow(await fs.createDir(dir, { recursive: false }, context));
      } else {
        getOrThrow(info);
        requireCurrent(!create || index !== parts.length - 1);
      }
      requireCurrent((await files.lstat(dir)).isDirectory() && (await files.realpath(dir)) === dir);
    }
    return dir;
  }
  async function execute(input: unknown, call?: Pick<PoApprovedCall, 'approvalId' | 'pinnedSnapshots'>) {
    requireCurrent(call?.pinnedSnapshots);
    const approval = resolveApproval();
    requireCurrent(approval);
    const request = input as TargetRequest;
    const images: Uint8Array[] = [];
    let decision: PoApprovalDecisionStatus;
    let text: string;
    try {
      const revision = (await state.targets()).find((t) => t.requestRevisionId === request.requestRevisionId);
      requireCurrent(
        revision &&
          requestOf(revision).requestRevisionId === request.requestRevisionId &&
          requestOf(request).requestRevisionId === request.requestRevisionId,
      );
      const row = await decisionFor(request, approval);
      requireCurrent(row?.state === 'running' && row.approvalId === call.approvalId);
      decision = row;
      requireCurrent(call.pinnedSnapshots.length === request.provenance.frameManifest.length);
      text = manifest(request, row);
      for (const [i, frame] of request.provenance.frameManifest.entries()) {
        const pin = call.pinnedSnapshots[i];
        requireCurrent(pin?.sha256 === frame.sha256 && pin.path === artifactPath(frame.path));
        requireCurrent(approval === resolveApproval());
        const bytes = await approval.readPinnedArtifact?.(row.approvalId, i);
        verifyPng(bytes, frame.sha256);
        requireCurrent(pin.sizeBytes === bytes.length);
        images.push(bytes);
      }
      requireCurrent((await verify(request.provenance, request.reportPath)) === request.reportDigest);
    } catch {
      throw new TargetApprovalStaleError();
    }
    requireCurrent(approval === resolveApproval());
    const dir = await directory(request, decision.approvalId, true);
    requireCurrent(dir);
    for (const [i, bytes] of images.entries()) {
      requireCurrent(approval === resolveApproval());
      const file = path.join(dir, i + '.png');
      await writeFileAtomic(fs, file, bytes, context, path);
      verifyPng(await files.readFile(file), request.provenance.frameManifest[i].sha256);
    }
    requireCurrent(approval === resolveApproval());
    await writeFileAtomic(fs, path.join(dir, 'manifest.json'), text, context, path);
    return { revisionDir: dir, impact };
  }
  const serial = createSerialRunner();
  async function refresh(persist: boolean, artifactId?: string) {
    const approval = resolveApproval();
    const revisions = (await state.targets()).filter(
      (t) => t.provenance.checkoutRoot === checkoutRoot && (artifactId === undefined || t.artifactId === artifactId),
    );
    for (const t of revisions) {
      const before = JSON.stringify(t);
      const row = await decisionFor(t, approval);
      requireCurrent(approval === resolveApproval());
      if (!row) {
        t.state = t.approvalId ? 'stale' : 'none';
        if (persist && JSON.stringify(t) !== before) await state.saveTarget(t);
        continue;
      }
      const { approvalId, decidedBy, decidedAt, contentDigest } = row;
      Object.assign(t, { approvalId, decidedBy, decidedAt, contentDigest });
      switch (row.state) {
        case 'pending':
        case 'denied':
        case 'cancelled':
        case 'failed':
          t.state = row.state;
          break;
        case 'withdrawn':
          t.state = 'cancelled';
          break;
        case 'approved':
        case 'running':
          t.state = 'approved-applying';
          break;
        case 'interrupted':
        case 'succeeded': {
          const interrupted = row.state === 'interrupted';
          t.state = interrupted ? 'interrupted-unverified' : 'stale';
          const inspection = {
            revisionDirExists: false,
            manifestFound: false,
            manifestReadable: false,
            priorVerifiedBaselineUntouched: true as const,
          };
          if (interrupted) t.inspection = inspection;
          try {
            const dir = await directory(t, approvalId, false);
            if (!dir) break;
            t.revisionDir = dir;
            inspection.revisionDirExists = true;
            const file = path.join(dir, 'manifest.json');
            inspection.manifestFound = (await files.lstat(file)).isFile();
            const text = await files.readFile(file, 'utf8');
            inspection.manifestReadable = true;
            if (interrupted) break;
            requireCurrent(requestOf(t).requestRevisionId === t.requestRevisionId && text === manifest(t, row));
            for (const [i, frame] of t.provenance.frameManifest.entries())
              verifyPng(await files.readFile(path.join(dir, i + '.png')), frame.sha256);
            requireCurrent((await verify(t.provenance, t.reportPath)) === t.reportDigest);
            t.state = 'approved';
          } catch {
            /* Never promote interrupted, missing, or unverifiable publications. */
          }
          break;
        }
      }
      requireCurrent(approval === resolveApproval());
      if (persist && JSON.stringify(t) !== before) await state.saveTarget(t);
    }
    requireCurrent(approval === resolveApproval());
    return revisions;
  }
  return {
    policy,
    execute,
    reconcile: () => serial(() => refresh(true)),
    // saveTarget itself notifies subscribers. Channel projections must not write back.
    snapshot: (artifactId: string) => refresh(false, artifactId),
  };
}
