import { useT } from '@agimon-ai/po-core/web';
import { Button, UnlockIcon } from '@agimon-ai/po-web-components';

import { setAgentLock } from '../../stores/sessionStore';

/** The prompt-area gate while the local agent is locked so a remote MCP agent can work. */
export function AgentLockPanel({ sessionId }: { sessionId: string }) {
  const t = useT();
  return (
    <div
      data-testid="agent-locked"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-po-border bg-po-deep px-3 py-3"
    >
      <div className="min-w-0">
        <p className="text-base font-semibold text-po-hi">
          {t('webDashboard.session.agentLocked', 'local agent locked')}
        </p>
        <p className="text-sm leading-relaxed text-po-dim">
          {t(
            'webDashboard.session.agentLockedDescription',
            'it will not start turns, so remote MCP agents can work without it. unlock to chat here.',
          )}
        </p>
      </div>
      <Button variant="primary" size="md" data-testid="agent-unlock" onClick={() => setAgentLock(false, sessionId)}>
        <UnlockIcon className="h-3 w-3" />
        {t('webDashboard.session.unlockAgent', 'unlock agent')}
      </Button>
    </div>
  );
}
