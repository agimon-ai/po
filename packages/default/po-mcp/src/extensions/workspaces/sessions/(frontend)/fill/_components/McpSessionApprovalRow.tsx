import { useT } from '@agimon-ai/po-core/web';
import { Switch } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { McpSessionApprovalStatus } from '../../../../../../types/webMcp';

const SWITCH_ID = 'mcp-session-auto-approve';
const HELP_ID = 'mcp-session-auto-approve-help';
const PENDING_TIMEOUT_MS = 5000;

export interface McpSessionApprovalRowProps {
  status: McpSessionApprovalStatus;
  /** No session to send the change to yet. */
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

/** This session's "Auto-approve destructive MCP tools" switch; the Po-wide setting locks it on. */
export function McpSessionApprovalRow({ status, disabled, onCheckedChange }: McpSessionApprovalRowProps) {
  const t = useT();
  const [pendingTarget, setPendingTarget] = useState<boolean | undefined>(undefined);
  const effectivePending =
    pendingTarget !== undefined && (status.session === pendingTarget || status.host) ? undefined : pendingTarget;
  useEffect(() => {
    if (effectivePending === undefined) return;
    const timer = setTimeout(() => setPendingTarget(undefined), PENDING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [effectivePending]);

  const busy = effectivePending !== undefined;
  return (
    <section data-testid="context-mcp-approval" className="flex flex-col gap-2 border-b border-po-border px-3 py-3">
      <div className="flex min-w-0 items-start gap-3 px-1">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <label htmlFor={SWITCH_ID} className="text-sm font-semibold text-po-hi">
            {t('mcp.ui.autoApproveDestructiveTools', 'Auto-approve destructive MCP tools')}
          </label>
          <p id={HELP_ID} className="text-sm leading-relaxed text-po-dim">
            {status.host
              ? t(
                  'mcp.ui.lockedOnByHostMcpSettings',
                  'Locked on by this host’s MCP settings. Turn it off there to be asked again.',
                )
              : status.session
                ? t(
                    'mcp.ui.thisSessionOnlyItStaysOnWhenTheSession',
                    'This session only. It stays on when the session restarts.',
                  )
                : t(
                    'mcp.ui.poAsksBeforeEachOneHereAndOnHome',
                    'Po asks before each one, here and on Home. Read-only tools run straight away.',
                  )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {status.host ? (
            <span className="text-xs font-medium text-po-dim">{t('mcp.ui.lockedOn', 'Locked on')}</span>
          ) : null}
          <Switch
            id={SWITCH_ID}
            data-testid="context-mcp-approval-switch"
            aria-describedby={HELP_ID}
            aria-readonly={status.host || undefined}
            aria-busy={busy || undefined}
            checked={status.host || (effectivePending ?? status.session)}
            disabled={disabled || status.host || busy}
            onCheckedChange={(next) => {
              setPendingTarget(next);
              onCheckedChange?.(next);
            }}
          />
        </div>
      </div>
    </section>
  );
}
