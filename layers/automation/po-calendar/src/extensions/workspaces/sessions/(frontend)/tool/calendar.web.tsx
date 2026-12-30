import { currentLocale, defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { CalendarToolCard } from './_components/CalendarToolCard';
import { CALENDAR_CARD_TOOLS, calendarActivity } from './_lib/calendarToolView';
export default defineToolRenderer({
  tools: [...CALENDAR_CARD_TOOLS],
  activity: (props) => calendarActivity(props, currentLocale(), t),
  message: CalendarToolCard,
});
