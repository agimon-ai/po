import { defineFill } from '@agimon-ai/po-core/native';

import { BlockerDecisions } from './_components/BlockersFill.native';
export default defineFill({
  slot: 'home-attention',
  id: 'blocker-decisions',
  order: 5,
  data: { homeSection: 'decisions' },
  component: BlockerDecisions,
});
