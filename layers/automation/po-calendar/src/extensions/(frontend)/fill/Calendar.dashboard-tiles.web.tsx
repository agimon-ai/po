import { defineFill, t } from '@agimon-ai/po-core/web';
import { CalendarIcon } from '@agimon-ai/po-web-components';

import { CalendarHomeCard } from './_components/CalendarHomeCard';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'calendar',
  order: 20,
  data: {
    version: 1,
    get title() {
      return t('calendar.ui.calendar', 'Calendar');
    },
    icon: CalendarIcon,
    size: 'wide',
    column: 'side',
    surfaces: ['home', 'workspace'],
  },
  component: (props) => <CalendarHomeCard {...props} bodyOnly />,
});
