import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { RenderProvenance } from '../../types/renderProvenance';
import type { StoryReview } from '../storyReview/type';
import { requireReview, type AssistantDisposition, type RequestOptions } from './type';

type Frame = RenderProvenance['frameManifest'][number];
type Identity = { elementRef: string; selector?: string; part?: string; role?: string; accessibleName?: string };
function step(frame: Frame) {
  const descriptor = frame.stepDescriptor as
    | { stepId: string; action: string; interactionPlanDigest: string; targetElementRef?: string }
    | undefined;
  requireReview(descriptor?.stepId && descriptor.action && descriptor.interactionPlanDigest);
  return descriptor;
}
function uniqueFrame(row: StoryReview, id?: string) {
  const frames = row.provenance.frameManifest.filter((f) => f.frameId === id);
  requireReview(frames.length === 1);
  return frames[0];
}
function matchTarget(before: Frame, after: Frame, ref: string, expectedRef?: string) {
  const ambiguous = 'ambiguous-replacement-target';
  const identities = (frame: Frame) => {
    const items: Identity[] = Array.isArray(frame.descriptors) ? frame.descriptors.slice() : [];
    const target = frame.targetIdentity as Identity | undefined;
    if (target && !items.some((item) => item.elementRef === target.elementRef)) items.push(target);
    return items;
  };
  const sources = identities(before).filter((item) => item.elementRef === ref);
  requireReview(sources.length === 1, ambiguous);
  const source = sources[0];
  const candidates = identities(after);
  const exact = candidates.filter((item) => item.elementRef === ref);
  const equivalent = (item: Identity) =>
    source.role &&
    source.accessibleName &&
    item.role === source.role &&
    item.accessibleName === source.accessibleName &&
    ((source.selector && item.selector === source.selector) || (source.part && item.part === source.part));
  if (!exact.length) requireReview(identities(before).filter(equivalent).length === 1, ambiguous);
  const matches = exact.length ? exact : candidates.filter(equivalent);
  requireReview(
    matches.length === 1 && matches[0].elementRef && (!expectedRef || matches[0].elementRef === expectedRef),
    ambiguous,
  );
}

// T5 validates the model response before persistence. Recheck completeness and
// consistency against the actual replacement manifest, not a caller's pass claim.
function complete(row: StoryReview) {
  const rules = Object.keys(row.effectiveRuleDigests ?? {});
  const frames = row.provenance.frameManifest;
  requireReview(
    row.status === 'completed' &&
      !row.statusBeforeDrift &&
      row.provenance.interactionCoverage === 'captured' &&
      row.provenance.incompleteEvidence.length === 0 &&
      row.evaluations.length === rules.length * frames.length,
  );
  for (const frame of frames) {
    const descriptor = step(frame);
    requireReview(
      frame.stepOutcome === 'captured' && !(Array.isArray(frame.incompleteEvidence) && frame.incompleteEvidence.length),
    );
    for (const ruleId of rules) {
      const matches = row.evaluations.filter((e) => e.frameId === frame.frameId && e.ruleId === ruleId);
      const e = matches[0];
      requireReview(
        matches.length === 1 &&
          e.stepId === descriptor.stepId &&
          e.interactionState === descriptor.action &&
          e.targetElementRef === descriptor.targetElementRef &&
          ((e.outcome === 'pass' && e.note === undefined) || e.outcome === 'fail') &&
          (e.outcome === 'fail') === row.findings.some((f) => f.frameId === frame.frameId && f.ruleId === ruleId),
      );
    }
  }
}
export async function verify(
  options: RequestOptions,
  row: StoryReview,
  replacement: StoryReview,
  input: AssistantDisposition,
) {
  const original = row.findings.find((f) => f.findingId === input.findingId)!;
  const a = row.provenance,
    b = replacement.provenance;
  requireReview(
    replacement.artifactId !== row.artifactId &&
      replacement.capturedAt > row.capturedAt &&
      a.checkoutRoot === b.checkoutRoot &&
      a.storyPath === b.storyPath &&
      a.storyExport === b.storyExport &&
      a.selector === b.selector &&
      a.renderHostPath === b.renderHostPath &&
      a.subsystemId === b.subsystemId &&
      a.resolvedColorScheme === b.resolvedColorScheme &&
      a.platform === b.platform &&
      a.viewport.width === b.viewport.width &&
      a.viewport.height === b.viewport.height &&
      a.fixtureArgsDigest === b.fixtureArgsDigest &&
      JSON.stringify(a.capturePolicy) === JSON.stringify(b.capturePolicy),
  );
  const digest = row.effectiveRuleDigests?.[original.ruleId];
  requireReview(digest && digest === replacement.effectiveRuleDigests?.[original.ruleId], 'rubric-definition-changed');
  const before = uniqueFrame(row, original.frameId),
    after = uniqueFrame(replacement, input.replacementFrameId);
  const oldStep = step(before),
    newStep = step(after);
  requireReview(
    oldStep.action === newStep.action &&
      oldStep.stepId === newStep.stepId &&
      oldStep.interactionPlanDigest === newStep.interactionPlanDigest,
  );
  requireReview(
    Boolean(oldStep.targetElementRef) === Boolean(newStep.targetElementRef),
    'ambiguous-replacement-target',
  );
  if (oldStep.targetElementRef) {
    requireReview(
      (before.targetIdentity as Identity | undefined)?.elementRef === oldStep.targetElementRef &&
        (after.targetIdentity as Identity | undefined)?.elementRef === newStep.targetElementRef,
      'ambiguous-replacement-target',
    );
    matchTarget(before, after, oldStep.targetElementRef, newStep.targetElementRef);
  }
  if (original.elementRef && original.elementRef !== oldStep.targetElementRef)
    matchTarget(before, after, original.elementRef);
  if (!original.elementRef && (original.selector || original.part)) {
    const matches = (before.descriptors as Identity[] | undefined)?.filter(
      (item) =>
        (!original.selector || original.selector === item.selector) && (!original.part || original.part === item.part),
    );
    requireReview(matches?.length === 1, 'ambiguous-replacement-target');
    matchTarget(before, after, matches[0].elementRef);
  }
  complete(replacement);
  requireReview(
    replacement.evaluations.some(
      (e) => e.frameId === after.frameId && e.ruleId === original.ruleId && e.outcome === 'pass',
    ),
  );
  for (const frame of [before, ...b.frameManifest]) {
    const data = await options.readFrame(frame.path).catch(() => undefined);
    requireReview(data && sha256(data) === frame.sha256);
  }
  requireReview(await options.current(replacement).catch(() => false));
  return {
    replacementArtifactId: replacement.artifactId,
    replacementFrameId: after.frameId,
    replacementReviewId: replacement.reviewId,
    beforeDigest: before.sha256,
    afterDigest: after.sha256,
  };
}
