import { defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';

import { AgentModelsRepositoryPanel } from './_components/AgentModelsRepositoryPanel';

/** Per-agent models for one repository, under the Team defaults on its Plugins > Team page. */
export default defineRepositorySettingsPanel({
  label: 'Agent models',
  detail: 'Choose a model or thinking level for one agent. It wins over its agent file and the Team defaults.',
  order: 100,
  component: AgentModelsRepositoryPanel,
});
