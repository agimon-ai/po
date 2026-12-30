import { defineFill } from '@agimon-ai/po-core/native';

import { CalendarHomeCard } from './_components/CalendarHomeCard.native';

// The card and page join every paired computer, so the phone shows one card, not one per computer.
export default defineFill({
  slot: 'home-apps',
  id: 'calendar',
  data: { combinesComputers: true },
  component: CalendarHomeCard,
});
