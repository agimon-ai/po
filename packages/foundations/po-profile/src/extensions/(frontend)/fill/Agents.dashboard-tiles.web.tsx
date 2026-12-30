import { defineFill } from '@agimon-ai/po-core/web';
import { UsersIcon } from '@agimon-ai/po-web-components';

import { ProfileDashboardTile } from '../_components/ProfileSurfaces';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'agents',
  order: 40,
  data: { version: 1, title: 'Your agents', icon: UsersIcon, size: 'wide', column: 'side', surfaces: ['home'] },
  component: ProfileDashboardTile,
});
