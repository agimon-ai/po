import { useT } from '@agimon-ai/po-core/web';
import { EmptyState, Kbd, MessageIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { openGeneralSession, openNewSession } from '../stores/newSessionStore';
import { sessionsStore, UPDATE_REQUIRED_REASON } from '../stores/sessionsStore';

/**
 * What the cockpit shows before there is anything to show.
 *
 * It stands where the conversation goes, and it stands alone: the composer and
 * the selection bar address a session's agent, so with no session there is
 * nothing for them to address and the page hides them rather than offering a
 * box that sends nowhere.
 *
 * New session opens the same dialog the rail's plus and ctrl+t open, so a
 * session starts the same way however you asked for it. Create workspace is the
 * quieter second step, the same dialog the rail's add workspace opens.
 *
 * With no session there is no activity dock notice either, so an outdated app
 * says so here.
 */
export function WelcomePanel() {
  const t = useT();
  const updateRequired = useStore(sessionsStore, (state) => state.updateRequired);
  return (
    <EmptyState
      data-testid="welcome"
      size="page"
      icon={<MessageIcon />}
      title={t('webDashboard.welcome.title', 'No session yet')}
      description={t('webDashboard.welcome.description', 'Start a session to work with Po. No workspace needed.')}
      action={{
        label: t('webDashboard.welcome.newSession', 'New session'),
        onAction: () => openGeneralSession(),
        // An outdated app cannot start sessions; the notice below says why.
        disabled: updateRequired,
        testId: 'welcome-new-session',
      }}
      secondaryAction={{
        label: t('webDashboard.welcome.createWorkspace', 'Create workspace'),
        onAction: () => openNewSession(null),
        disabled: updateRequired,
      }}
    >
      <span className="flex flex-wrap items-center justify-center gap-1.5 text-sm text-po-dim">
        <Kbd>ctrl+t</Kbd> {t('webDashboard.welcome.newSessionHint', 'new session')} · <Kbd>ctrl+k</Kbd>{' '}
        {t('webDashboard.welcome.commandsHint', 'commands')}
      </span>
      {updateRequired ? (
        <output data-testid="welcome-update-required" className="block text-sm text-po-magenta">
          {UPDATE_REQUIRED_REASON}
        </output>
      ) : null}
    </EmptyState>
  );
}
