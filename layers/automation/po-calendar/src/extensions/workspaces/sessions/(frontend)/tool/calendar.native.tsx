import { currentLocale, defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { CalendarToolCard } from './_components/CalendarToolCard.native';
import { calendarActivity, type CALENDAR_CARD_TOOLS } from './_lib/calendarToolView';

export default defineToolRenderer({
  // Native renderer discovery reads literals here, not arrays in platform-neutral files.
  tools: [
    'calendar_schedule',
    'calendar_list',
    'calendar_cancel',
    'calendar_update',
    'calendar_pause',
    'calendar_resume',
    'calendar_run_now',
    'calendar_history',
    'loop_start',
    'loop_list',
    'loop_stop',
  ] satisfies typeof CALENDAR_CARD_TOOLS,
  activity: (props) => calendarActivity(props, currentLocale(), t),
  message: CalendarToolCard,
});
