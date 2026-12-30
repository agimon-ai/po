import { useLocale, useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';

import { calendarCardSummary } from '../_lib/calendarToolView';
import { CalendarToolCardView } from './CalendarToolCardView';

export function CalendarToolCard(props: ToolMessageRenderProps) {
  const locale = useLocale();
  const t = useT();
  return <CalendarToolCardView toolName={props.toolName} fixture={calendarCardSummary(props, locale, t)} />;
}
