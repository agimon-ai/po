import { useT } from '@agimon-ai/po-core/web';
import { MessageIcon, ReferenceChip, type ReferenceRenderer } from '@agimon-ai/po-web-components';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';

import { defaultHostId, qualifyHostId, splitHostId } from '../../lib/hostIdentity';
import { resolveSessionReference, SESSION_REFERENCE_SCHEME } from '../../lib/sessionMentions';
import { mentionableSessions, sessionsStore } from '../../stores/sessionsStore';

const NO_WORKSPACES = {};

/**
 * An `@session:<token>` in a message from `senderId`: the session it named on the sender's computer as a chip that
 * opens it, or the plain token once that session is gone.
 */
function SessionMention({ reference, senderId }: { reference: string; senderId: string | null }) {
  const t = useT();
  const navigate = useNavigate();
  const target = useStore(sessionsStore, (state) => {
    const resolved = resolveSessionReference(reference, mentionableSessions(state, NO_WORKSPACES, senderId, 0));
    const hostId = (senderId === null ? undefined : splitHostId(senderId)?.hostId) ?? defaultHostId();
    // A single-host page keys its sessions by their bare id.
    if (resolved === undefined) return null;
    return hostId === undefined ? resolved.id : qualifyHostId(hostId, resolved.id);
  });
  const name = useStore(sessionsStore, (state) => (target === null ? null : state.byId[target]?.summary.name));
  if (target === null || name == null) return <>@{reference}</>;
  const label = name.trim() || t('webDashboard.session.untitled', 'Untitled');
  return (
    <ReferenceChip
      icon={<MessageIcon aria-hidden />}
      label={label}
      reference={`@${reference}`}
      onOpen={() => void navigate({ to: '/session/$sessionId', params: { sessionId: target } })}
      testId="session-mention"
    />
  );
}

/** Draws session references in `senderId`'s messages as chips and leaves every other scheme to the Markdown's text. */
export function sessionReferenceRenderer(senderId: string | null): ReferenceRenderer {
  return (reference) =>
    reference.startsWith(SESSION_REFERENCE_SCHEME) ? (
      <SessionMention reference={reference} senderId={senderId} />
    ) : undefined;
}
