import { defineFill, t } from '@agimon-ai/po-core/web';
import { ActivityIcon } from '@agimon-ai/po-web-components';

import { MetricsDashboardTile } from './_components/MetricsDashboardTile';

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
    dataScope: 'host',
    surfaces: ['workspace'],
  },
  component: MetricsDashboardTile,
});
