import { defineFill } from '@agimon-ai/po-core/native';
import { UsersIcon } from '@agimon-ai/po-native-components';

import { ProfileDashboardTile } from '../../../(frontend)/_components/ProfileSurfaces.native';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'profiles',
  order: 40,
  data: { version: 1, title: 'Profiles', icon: UsersIcon, size: 'wide', surfaces: ['workspace'] },
  component: ProfileDashboardTile,
});
