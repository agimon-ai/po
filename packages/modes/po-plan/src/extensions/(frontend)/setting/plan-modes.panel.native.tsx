import { defineSettingsPanel } from '@agimon-ai/po-core/native';

import { PlanModesSettingsPanel } from './_components/PlanModesSettingsPanel.native';

export default defineSettingsPanel({
  label: 'Plan modes',
  detail: 'Your own Plan modes, offered in every session on this computer after Normal.',
  order: 100,
  component: PlanModesSettingsPanel,
});
