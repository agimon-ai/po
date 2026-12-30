import { defineFill } from '@agimon-ai/po-core/web';

import { BlockerDecisions } from './_components/BlockersFill.web';
export default defineFill({
  slot: 'home-attention',
  id: 'blocker-decisions',
  order: 5,
  data: { homeSection: 'decisions' },
  component: BlockerDecisions,
});
