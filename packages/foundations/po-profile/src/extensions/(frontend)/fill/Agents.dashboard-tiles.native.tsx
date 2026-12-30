import { defineFill } from '@agimon-ai/po-core/native';
import { UsersIcon } from '@agimon-ai/po-native-components';

import { ProfileHomeTile } from '../_components/ProfileSurfaces.native';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'agents',
  order: 40,
  data: {
    version: 1,
    title: 'Your agents',
    icon: UsersIcon,
    size: 'wide',
    surfaces: ['home'],
    combinesComputers: true,
  },
  component: ProfileHomeTile,
});
