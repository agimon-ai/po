import { redactGoalEvidence, type ReviewImage, type ReviewRule, type ReviewRequest } from '@agimon-ai/po-core/review';

import type { RenderProvenance } from '../../types/renderProvenance';

export function buildStoryRequest(input: {
  frames: RenderProvenance['frameManifest'];
  guidelines: readonly { path: string; text: string }[];
  themeVerification: string;
  rules: readonly ReviewRule[];
  models: readonly string[];
  images: readonly ReviewImage[];
}): ReviewRequest {
  const frames = input.frames.map((frame) => {
    const descriptor = frame.stepDescriptor as
      | { stepId?: string; action?: string; targetElementRef?: string }
      | undefined;
    const geometry = frame.descriptors as { elementRef: string }[] | undefined;
    return {
      frameId: frame.frameId,
      interactionState: descriptor?.action ?? frame.label ?? 'rest',
      stepOutcome: frame.stepOutcome ?? 'unsupported',
      stepId: descriptor?.stepId,
      targetElementRef: descriptor?.targetElementRef,
      elementRefs: geometry?.map((item) => item.elementRef),
    };
  });
  const guidelines = input.guidelines.map(({ text }, index) => ({
    id: 'guide-' + index,
    text: redactGoalEvidence(text),
  }));
  const structure = JSON.stringify({ frames, guidelineIds: guidelines.map((item) => item.id) });
  const text = JSON.stringify(
    {
      themeVerification: input.themeVerification,
      guidelines,
      geometry: input.frames.map(
        ({
          frameId,
          descriptors,
          viewport,
          incompleteEvidence,
          activeAnimations,
          reducedMotionRespected,
          consoleErrors,
          pageErrors,
        }) => ({
          frameId,
          descriptors,
          viewport,
          incompleteEvidence,
          activeAnimations,
          reducedMotionRespected,
          consoleErrors,
          pageErrors,
        }),
      ),
    },
    (_, value) => (typeof value === 'string' ? redactGoalEvidence(value) : value),
  );
  if (
    structure.length > 16384 ||
    text.length > 65536 ||
    !frames.length ||
    frames.length !== input.images.length ||
    frames.length > 8
  )
    throw new Error('Invalid or excessive Story evidence.');
  return {
    subject: 'story.review',
    phase: 'after',
    facts: {},
    pinModels: true,
    models: input.models,
    tools: 'none',
    ruleScope: 'inline-only',
    findingFormat: 'story-annotated',
    strict: true,
    maxImages: 8,
    maxOutputTokens: 12288,
    rules: input.rules.map(({ id, severity, prose }) => ({ id, severity, prose: redactGoalEvidence(prose) })),
    content: { images: input.images, structure, text },
  };
}
