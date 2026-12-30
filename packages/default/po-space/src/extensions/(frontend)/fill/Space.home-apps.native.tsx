import { defineFill } from '@agimon-ai/po-core/native';

import { SpaceHomeCard } from '../_components/SpaceHost.native';

// The card reads every computer of one person, so the phone shows one card, not one per computer.
export default defineFill({
  slot: 'home-apps',
  id: 'space',
  data: { combinesComputers: true },
  component: SpaceHomeCard,
});
