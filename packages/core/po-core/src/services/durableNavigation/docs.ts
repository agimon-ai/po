import { defineDoc } from '@agimon-ai/po-agent';

// Evidence of a former main branch, not just a conversation ID supplied by a package.
// Forks start unmarked, so children cannot inherit authority from their parent.
export const FormerMainBranchDoc = defineDoc<{ formerMain: boolean }>({
  kind: 'po.navigation.former-main',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: () => false,
  initial: () => ({ formerMain: false }),
});
