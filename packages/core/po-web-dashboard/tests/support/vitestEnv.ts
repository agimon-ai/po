import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach } from 'vitest';

import { resetDashboardState } from '../../src/web/stores/dashboardStateStore';

beforeEach(() => {
  bindSessionApiWorkspace(() => 'test-workspace');
  resetDashboardState();
});
