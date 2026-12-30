import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { ActivityIcon } from '@agimon-ai/po-web-components';

import { MetricsPanel } from './_components/MetricsPanel';
import { pluginLogo } from './_components/pluginLogo';
export default defineSettingsPanel({
  label: 'Metrics',
  logo: pluginLogo,
  detail: 'Recorded usage, token attribution and issues',
  icon: ActivityIcon,
  component: MetricsPanel,
});
