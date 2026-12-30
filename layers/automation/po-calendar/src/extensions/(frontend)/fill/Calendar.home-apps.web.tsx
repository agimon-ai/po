import { defineFill } from '@agimon-ai/po-core/web';

import { CalendarHomeCard } from './_components/CalendarHomeCard';

// The wide column: upcoming events read best with room for their titles.
export default defineFill({ slot: 'home-apps', id: 'calendar', data: { column: 'main' }, component: CalendarHomeCard });
