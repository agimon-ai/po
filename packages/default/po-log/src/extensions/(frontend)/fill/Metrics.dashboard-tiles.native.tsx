import { defineFill, t } from '@agimon-ai/po-core/native';
import { ActivityIcon } from '@agimon-ai/po-native-components';

import { MetricsDashboardTile } from './_components/MetricsDashboardTile.native';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'metrics',
  order: 30,
  data: {
    version: 1,
    get title() {
      return t('log.ui.metricsTitle', 'Metrics');
    },
    icon: ActivityIcon,
    size: 'small',
    column: 'side',
    combinesComputers: true,
    surfaces: ['workspace'],
  },
  component: MetricsDashboardTile,
});
