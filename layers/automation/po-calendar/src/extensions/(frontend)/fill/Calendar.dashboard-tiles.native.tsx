import { defineFill, t } from '@agimon-ai/po-core/native';
import { CalendarIcon } from '@agimon-ai/po-native-components';

import { CalendarHomeCard } from './_components/CalendarHomeCard.native';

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
    // Home combines computers. Workspace surfaces never deduplicate across workspace identities.
    combinesComputers: true,
  },
  component: (props) => <CalendarHomeCard {...props} bodyOnly />,
});
