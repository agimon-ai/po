import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

/** Subagents may read, render and write explicit outputs; only the main agent restarts the shared renderer. */
export const DESIGN_ACCESS = {
  caller: 'any',
  childScope: 'honors-run-child',
  effect: 'read',
  members: {
    review: { effect: 'session' },
    reviewStatus: { effect: 'read' },
    reviewPending: { caller: 'main', effect: 'read' },
    reviewDisposition: { caller: 'main', effect: 'session' },
    requestTargetApproval: {
      caller: 'main',
      effect: 'write',
      outputs: Object.freeze([{ key: 'baselinePath' }, { key: 'manifestPath' }]),
    },
    applyStyleRuleProposal: { caller: 'main', effect: 'write', outputs: [{ key: 'targetPath' }] },
    componentVisual: { effect: 'session' },
    check: { effect: 'write', outputs: [{ key: 'reportPath', optional: true }] },
    preview: { effect: 'write', outputs: [{ key: 'outputPath', optional: true }] },
    restart: { caller: 'main', effect: 'write' },
  },
} as const satisfies NonNullable<PoCodemodeNamespace['access']>;
