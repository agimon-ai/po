import { defineFill } from '@agimon-ai/po-core/native';

import { BlockersTile } from './_components/BlockersFill.native';
export default defineFill({
  slot: 'dashboard-tiles',
  id: 'blockers',
  order: 5,
  data: { version: 1, title: 'Blockers', size: 'wide', surfaces: ['home'], homeSection: 'blockers' },
  component: BlockersTile,
});
