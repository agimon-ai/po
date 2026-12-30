import { defineDockFace, t } from '@agimon-ai/po-core/native';

import { CalendarPanel } from './_components/CalendarPanel.native';
export default defineDockFace({
  id: 'calendar',
  get label() {
    return t('calendar.ui.calendar', 'Calendar');
  },
  order: 40,
  panel: CalendarPanel,
});
