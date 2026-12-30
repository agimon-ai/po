import { useLocale, useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { api } from '../../../../../../../generated/client';
import { useCalendarRevision } from '../../_lib/calendarRevision';
import { qualifyCalendarId, useCalendar } from '../../_lib/useCalendar';
import { CalendarDialogs } from './CalendarDialogs';
import { CalendarTarget } from './CalendarPanelView';
export function CalendarPanel(props: WebPluginSlotProps) {
  if (!props.sessionId) return null;
  return <CalendarSession key={props.sessionId} sessionId={props.sessionId} openSession={props.openSession} />;
}
function CalendarSession({ sessionId, openSession }: { sessionId: string } & Pick<WebPluginSlotProps, 'openSession'>) {
  const t = useT();
  const locale = useLocale();
  const model = useCalendar(api, sessionId, { locale, t }, 'panel', undefined, undefined, useCalendarRevision());
  const history = model.history;
  return (
    <CalendarTarget
      fixture={model.data}
      actions={model.actions}
      state={model.state}
      error={model.error}
      // Without a way to open the new session the person could not follow the change, so the ask stays hidden.
      onAsk={
        openSession && (async (id, request) => openSession(qualifyCalendarId(await model.ask(id, request), sessionId)))
      }
      runs={
        history && {
          eventId: history.event.id,
          items: history.items,
          more: history.cursor ? model.moreHistory : undefined,
          open: openSession && ((id) => openSession(qualifyCalendarId(id, sessionId))),
        }
      }
    >
      <CalendarDialogs model={model} />
    </CalendarTarget>
  );
}
