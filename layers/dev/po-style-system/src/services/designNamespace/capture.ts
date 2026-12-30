import type { FileSystem } from '@agimon-ai/po-core/platform';
import { redactGoalEvidence } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Schema } from 'effect';

import { StoryResolutionError } from '../../dataTypes/StoryResolutionError';
import type { RenderProvenance } from '../../types/renderProvenance';
import { enrichRenderProvenance } from '../storyTargetApproval';
import type { StyleSystemPath } from '../stylePath';
import type { DesignChildScope } from './type';

export async function captureStory(
  scope: DesignChildScope,
  fs: FileSystem,
  path: StyleSystemPath,
  input: Record<string, unknown>,
  signal: AbortSignal,
) {
  if (!scope.resolveStory) throw new Error('Story capture unavailable.');
  const resolved = await scope.resolveStory(input);
  if (resolved.status !== 'ready') throw new StoryResolutionError({ resolution: resolved });
  const c = resolved.context;
  const {
    checkoutRoot,
    sourceProjectPath,
    renderHostPath,
    storyPath,
    storyExport,
    componentTitle,
    colorScheme,
    platform,
    subsystemId,
    fixtureArgsDigest,
    renderContextFingerprint,
    viewport,
    fileDigests,
  } = c;
  const record = {
    storyPath: path.resolve(checkoutRoot, storyPath),
    storyExport,
    appPath: path.resolve(checkoutRoot, renderHostPath),
    componentName: componentTitle,
    storyName: input.storyName,
    selector: input.selector,
    darkMode: colorScheme === 'dark',
    ...viewport,
    renderContextFingerprint,
    interactions: input.interactions ?? 'safe-auto',
  };
  const base: RenderProvenance = {
    componentPath: c.componentPath,
    selector: c.selector,
    checkoutRoot,
    sourceProjectPath,
    renderHostPath,
    storyPath,
    storyExport,
    componentTitle,
    resolvedColorScheme: colorScheme,
    platform,
    subsystemId,
    fixtureArgsDigest,
    renderContextFingerprint,
    viewport,
    fileDigests,
    capturePolicy: record.interactions,
    interactionCoverage: 'unsupported',
    incompleteEvidence: c.warnings,
    frameManifest: [],
  };
  const snapshot = () =>
    typeof input.targetPath === 'string'
      ? enrichRenderProvenance(fs, base, input.targetPath, signal, path)
      : Promise.resolve(base);
  const before = await snapshot();
  signal.throwIfAborted();
  const result = await scope.renderer.call('get_component_visual', record, signal);
  if (result.isError) throw new Error(result.text);
  const meta = result.metadata;
  const after = await scope.resolveStory(input);
  if (
    !meta ||
    meta.storyPath !== record.storyPath ||
    meta.storyExport !== storyExport ||
    meta.renderHostPath !== record.appPath ||
    meta.componentTitle !== componentTitle ||
    meta.resolvedColorScheme !== colorScheme ||
    meta.viewport.width !== viewport.width ||
    meta.viewport.height !== viewport.height ||
    after.status !== 'ready' ||
    after.context.renderContextFingerprint !== renderContextFingerprint ||
    JSON.stringify(before) !== JSON.stringify(await snapshot())
  )
    throw new Error('Story capture identity changed.');
  const frames = meta.frameManifest;
  if (!result.images.length || result.images.length > 8 || (frames && frames.length !== result.images.length))
    throw new Error('Invalid Story frame manifest.');
  const frameManifest = result.images.map((image, index) => {
    const digest = sha256(Schema.decodeSync(Schema.Uint8ArrayFromBase64)(image.data));
    const frame = frames?.[index];
    if (frame && frame.sha256 !== digest) throw new Error('Story PNG drift.');
    const data = frame
      ? JSON.parse(JSON.stringify(frame, (_, value) => (typeof value === 'string' ? redactGoalEvidence(value) : value)))
      : { frameId: 'rest', stepOutcome: 'captured', label: 'rest' };
    return { ...data, path: '', sha256: digest };
  });
  const provenance: RenderProvenance = structuredClone({
    ...before,
    toolingVersions: meta.toolingVersions,
    capturePolicy: meta.capturePolicy ?? 'off',
    interactionCoverage: meta.interactionCoverage ?? 'unsupported',
    incompleteEvidence: [...c.warnings, ...(meta.incompleteEvidence ?? [])],
    frameManifest,
  });
  return { record, result, provenance };
}
