import type { SettingsPanelProps } from '@agimon-ai/po-core/web';

import { TeamAgentModels } from './TeamAgentModels';

/** Agent models in this host's config.yaml, below the Team defaults on Plugins > Team. */
export function AgentModelsSettingsPanel({ request, requestWithStepUp }: SettingsPanelProps) {
  return <TeamAgentModels scope="host" request={request} requestWithStepUp={requestWithStepUp} />;
}
