import type { RailWork, WebTemplateRailActions, WebTemplateRailSession } from '@agimon-ai/po-core/web';
import { RailSessionWork, useRailWorkOpen } from '@agimon-ai/po-web-dashboard/views';

import { AdvancedSessionCard } from './AdvancedSessionCard';

/** A session's workflows and sub sessions as tight lines under its card. */
export function AdvancedSessionWork({
  session,
  work,
  actions,
  readOnly = false,
}: {
  session: WebTemplateRailSession;
  work: RailWork<WebTemplateRailSession> | undefined;
  actions: WebTemplateRailActions;
  readOnly?: boolean;
}) {
  const { isOpen, toggle } = useRailWorkOpen();
  return (
    <RailSessionWork
      session={session}
      work={work}
      open={isOpen(session.id)}
      onToggle={toggle}
      onOpen={actions.openSession}
      renderRow={(target, line) => (
        <AdvancedSessionCard session={target} actions={actions} readOnly={readOnly} line={line} />
      )}
      className="-mt-1.5 mb-1"
      toggleClassName="px-3"
      listClassName="pl-6"
    />
  );
}
