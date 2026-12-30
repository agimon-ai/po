import { useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  Switch,
} from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { McpHostCapabilities } from '../../../../types/webMcp';
import {
  readMcpSettings,
  saveMcpSettings,
} from '../../../workspaces/(frontend)/repository-settings-panel/_lib/mcpSettingsApi';

const SWITCH_ID = 'mcp-auto-approve';
const HELP_ID = 'mcp-auto-approve-help';

export interface McpApprovalSettingsViewProps {
  checked: boolean;
  /** Reading or saving: the switch holds still. */
  busy?: boolean;
  /** Why the last read or save failed, said in terms of what sessions do now. */
  error?: string;
  onCheckedChange?: (checked: boolean) => void;
  onRetry?: () => void;
}

/** The Po-wide "run tools that change data without asking" preference. */
export function McpApprovalSettingsView({
  checked,
  busy,
  error,
  onCheckedChange,
  onRetry,
}: McpApprovalSettingsViewProps) {
  const t = useT();
  return (
    <SettingsSection data-testid="mcp-approval-settings">
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('mcp.ui.approval', 'Approval')}</SettingsSectionTitle>
      </SettingsSectionHeader>
      <SettingsSectionDescription>
        {t(
          'mcp.ui.approvalDescription',
          'Po asks before running an MCP tool that could change your data. Tools a server marks read-only always run straight away.',
        )}
      </SettingsSectionDescription>
      <SettingsCard>
        <SettingsRow changed={checked}>
          <SettingsRowText>
            <SettingsRowTitle>
              <label htmlFor={SWITCH_ID}>
                {t('mcp.ui.autoApproveDestructiveTools', 'Auto-approve destructive MCP tools')}
              </label>
            </SettingsRowTitle>
            <SettingsRowDescription id={HELP_ID}>
              {checked
                ? t(
                    'mcp.ui.autoApprovalOnHint',
                    'On for every session on this host, including ones already open. Turning this off restores prompts, except in sessions with their own auto-approve toggle on.',
                  )
                : t(
                    'mcp.ui.autoApprovalOffHint',
                    'Po asks before destructive MCP tools run. Sessions with their own auto-approve toggle on still run without asking. Subagents and background work never ask.',
                  )}
            </SettingsRowDescription>
            {error ? (
              <SettingsRowDescription role="alert" className="text-po-red">
                {error}
              </SettingsRowDescription>
            ) : null}
          </SettingsRowText>
          {error && onRetry ? (
            <Button variant="outline" size="sm" onClick={onRetry}>
              {t('mcp.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
          <Switch
            id={SWITCH_ID}
            data-testid="mcp-auto-approve-switch"
            aria-describedby={HELP_ID}
            checked={checked}
            disabled={busy}
            aria-busy={busy || undefined}
            onCheckedChange={onCheckedChange}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

type State =
  | { status: 'loading' }
  | { status: 'load-failed' }
  | { status: 'ready'; checked: boolean; saving?: boolean; failedTarget?: boolean };

export interface McpApprovalSettingsProps extends SettingsPanelProps {
  onCapabilities?: (capabilities: McpHostCapabilities | undefined) => void;
}

/** Reads the setting from the hub and saves each change straight away. */
export function McpApprovalSettings({ request, requestWithStepUp, onCapabilities }: McpApprovalSettingsProps) {
  const t = useT();
  const [state, setState] = useState<State>({ status: 'loading' });
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const result = await readMcpSettings(request);
    if (seq !== loadSeqRef.current) return;
    if ('error' in result) {
      setState({ status: 'load-failed' });
      return;
    }
    onCapabilities?.(result.value.capabilities);
    setState({ status: 'ready', checked: result.value.autoApproveDestructiveTools });
  }, [request, onCapabilities]);

  useEffect(() => {
    // Reading the person's settings is the external sync; the state it sets arrives after the request.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  const save = useCallback(
    async (target: boolean, previous: boolean) => {
      setState({ status: 'ready', checked: target, saving: true });
      const result = await saveMcpSettings(requestWithStepUp, { autoApproveDestructiveTools: target });
      if (!('error' in result)) onCapabilities?.(result.value.capabilities);
      setState(
        'error' in result
          ? { status: 'ready', checked: previous, failedTarget: target }
          : { status: 'ready', checked: result.value.autoApproveDestructiveTools },
      );
    },
    [requestWithStepUp, onCapabilities],
  );

  if (state.status !== 'ready') {
    return (
      <McpApprovalSettingsView
        checked={false}
        busy
        error={
          state.status === 'load-failed'
            ? t('mcp.ui.settingReadFailed', "Po couldn't read this setting just now.")
            : undefined
        }
        onRetry={() => void load()}
      />
    );
  }
  const { checked, saving, failedTarget } = state;
  return (
    <McpApprovalSettingsView
      checked={checked}
      busy={saving}
      error={
        failedTarget === undefined
          ? undefined
          : failedTarget
            ? t('mcp.ui.settingSaveFailedAsking', "Po couldn't save this just now, so sessions still ask first.")
            : t(
                'mcp.ui.settingSaveFailedAuto',
                "Po couldn't save this just now, so sessions still run these tools without asking.",
              )
      }
      onCheckedChange={(next) => void save(next, checked)}
      onRetry={failedTarget === undefined ? undefined : () => void save(failedTarget, checked)}
    />
  );
}
