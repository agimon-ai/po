import { defineFill, t } from '@agimon-ai/po-core/web';
import { TargetIcon } from '@agimon-ai/po-web-components';

import { ObjectivesTile } from '../_components/ObjectivesSurfaces';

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
