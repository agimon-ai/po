import { defineFill, t } from '@agimon-ai/po-core/native';
import { TargetIcon } from '@agimon-ai/po-native-components';

import { ObjectivesTile } from '../_components/ObjectivesSurfaces.native';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'objectives',
  order: 15,
  data: {
    version: 1,
    get title() {
      return t('intelligence.objectives.name', 'Objectives');
    },
    icon: TargetIcon,
    size: 'wide',
    surfaces: ['home', 'workspace'],
    open: { kind: 'page', id: 'objectives' },
  },
  component: ObjectivesTile,
});
