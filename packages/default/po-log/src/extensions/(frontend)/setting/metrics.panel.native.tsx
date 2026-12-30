import { defineSettingsPanel, t } from '@agimon-ai/po-core/native';

import { MetricsPanel } from './_components/MetricsPanel.native';

export default defineSettingsPanel({
  label: 'Metrics',
  get detail() {
    return t('log.ui.recordedUsageDetail', 'Recorded usage, token attribution and issues');
  },
  component: MetricsPanel,
});
