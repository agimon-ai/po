// @scaffold-generated
import { defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';

import { PlanModesRepositoryPanel } from './_components/PlanModesRepositoryPanel';

/** Shown below the host's repository picker on the Workspaces settings tab. */
export default defineRepositorySettingsPanel({
  label: 'Plan modes',
  detail: 'Plan modes for this repository. One with the same id as a mode on this computer replaces it here.',
  order: 100,
  component: PlanModesRepositoryPanel,
});
