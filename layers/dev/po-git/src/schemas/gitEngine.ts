import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { GitEngineService } from '@agimon-ai/po-sparo';

/** Bound under po-sparo's `PO_GIT_ENGINE_SERVICE` id. */
export const GIT_ENGINE_CONTRACT = defineServiceContract<GitEngineService>()('po/git-engine', {
  scope: 'workspace',
  description:
    'Checkout engine for worktrees: lists sparse profiles and creates, expands, reapplies and installs checkouts through Git, Rift or Sparo.',
});
