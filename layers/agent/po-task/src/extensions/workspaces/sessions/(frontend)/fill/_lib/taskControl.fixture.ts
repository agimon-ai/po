import type { RunControlV2, RunTarget } from './subagentRunControl';
export const storyTarget: RunTarget = {
  sessionId: 's1',
  identity: 'nadia-po-developer-1',
  runId: 'run-8f21',
  label: 'Nadia #8f21',
  canSteer: true,
};
export const exactControl: RunControlV2 = {
  version: 2,
  resolveTarget: () => storyTarget,
  steerWithOutcome: async () => ({ status: 'delivered' }),
  stopWithOutcome: async () => ({ status: 'submitted' }),
};

export const unconfirmedNotice = 'Delivery is unconfirmed. Check the run before sending again.';
export const uncertainControl: RunControlV2 = {
  ...exactControl,
  steerWithOutcome: async () => ({ status: 'unconfirmed', notice: unconfirmedNotice }),
};
