import { defineSettingsPanel } from '@agimon-ai/po-core/web';

import { PlanModesSettingsPanel } from './_components/PlanModesSettingsPanel';
// @scaffold-generated
import { pluginLogo } from './_components/pluginLogo';

/** A settings page this package draws itself, for content that config fields cannot shape. */
export default defineSettingsPanel({
  label: 'Plan modes',
  logo: pluginLogo,
  detail: 'Your own Plan modes, offered in every session on this computer after Normal.',
  order: 100,
  localOnly: true,
  component: PlanModesSettingsPanel,
});
