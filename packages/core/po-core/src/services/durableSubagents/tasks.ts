import { defineTask } from '@agimon-ai/po-agent';

/**
 * Owns a child conversation so it outlives the parent's turns. A background task that finishes at once: the
 * parent's Esc and idle waits stop at it, while the child keeps working and resumes with the Harness.
 */
export const SubagentAnchorTask = defineTask<null, { phase: 'done' }, null>({
  name: 'po.subagents.anchor',
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: (_anchor, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context),
  },
  abort: (_anchor, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});
