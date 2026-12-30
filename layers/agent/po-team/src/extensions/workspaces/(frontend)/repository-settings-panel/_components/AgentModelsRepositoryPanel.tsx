import type { RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';

import { TeamAgentModels } from '../../../../(frontend)/setting/_components/TeamAgentModels';

/** Agent models in the picked repository's config.yaml, addressed by its hub id, never its display path. */
export function AgentModelsRepositoryPanel({ repository, request, requestWithStepUp }: RepositorySettingsPanelProps) {
  return (
    <TeamAgentModels
      key={repository?.id ?? 'none'}
      scope="repository"
      {...(repository ? { workspaceId: repository.id } : {})}
      request={request}
      requestWithStepUp={requestWithStepUp}
    />
  );
}
