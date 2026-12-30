import { defineSettingsPanel } from '@agimon-ai/po-core/web';

import { AgentModelsSettingsPanel } from './_components/AgentModelsSettingsPanel';

/** Per-agent models for this host, under the Team defaults on Plugins > Team; agent names are runtime data, not fields. */
export default defineSettingsPanel({
  label: 'Agent models',
  detail: 'Choose a model or thinking level for one agent. It wins over its agent file and the Team defaults.',
  order: 100,
  component: AgentModelsSettingsPanel,
});
