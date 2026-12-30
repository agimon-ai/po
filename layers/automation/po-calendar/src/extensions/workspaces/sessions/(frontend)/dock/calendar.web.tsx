import { defineDockFace, t } from '@agimon-ai/po-core/web';
import { CalendarIcon } from '@agimon-ai/po-web-components';

import { CalendarPanel } from './_components/CalendarPanel';
export default defineDockFace({
  id: 'calendar',
  get label() {
    return t('calendar.ui.calendar', 'Calendar');
  },
  icon: CalendarIcon,
  order: 40,
  panel: CalendarPanel,
});
