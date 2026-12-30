import type { RailWork, WebTemplateRailActions, WebTemplateRailSession } from '@agimon-ai/po-core/web';
import { RailSessionWork, useRailWorkOpen } from '@agimon-ai/po-web-dashboard/views';

import { ElegantSessionCard } from './ElegantSessionCard';

/** A session's workflows and sub sessions under its card, lined up with the name rather than the portrait. */
export function ElegantSessionWork({
  session,
  work,
  actions,
}: {
  session: WebTemplateRailSession;
  work: RailWork<WebTemplateRailSession> | undefined;
  actions: WebTemplateRailActions;
}) {
  const { isOpen, toggle } = useRailWorkOpen();
  return (
    <RailSessionWork
      session={session}
      work={work}
      open={isOpen(session.id)}
      onToggle={toggle}
      onOpen={actions.openSession}
      renderRow={(target, line) => <ElegantSessionCard session={target} actions={actions} line={line} />}
      className="mt-0.5 mb-1 pl-5"
      listClassName="pl-6"
    />
  );
}
