import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

interface RepositoryRevision {
  readonly identity: string;
  readonly revision: string;
}

/** Host-owned workspace state, never inferred from repository files. */
export interface ModelGuidanceTrust {
  resolve(repositoryRoot: string): { current: RepositoryRevision; approved?: RepositoryRevision } | undefined;
}

export const MODEL_GUIDANCE_TRUST = defineServiceContract<ModelGuidanceTrust>()('po/model-guidance-trust', {
  scope: 'host',
  description: 'Resolve current and explicitly approved repository revisions for model guidance.',
});
