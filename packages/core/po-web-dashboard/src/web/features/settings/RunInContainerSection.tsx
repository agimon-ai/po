import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  ShieldIcon,
  Spinner,
  Switch,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type RefObject, useEffect, useRef } from 'react';

import type { SettingsRepository } from '../../../types/settings';
import type { SandboxProviderSummary } from '../../lib/hubApi';
import {
  askRunInContainer,
  cancelRunInContainer,
  confirmRunInContainer,
  loadSandboxProviders,
  retryRunInContainer,
  runInContainerStateOf,
  runInContainerStore,
  runningContainerSessions,
  sandboxProvidersStore,
  selectSandbox,
  type RunInContainerDialog,
  type RunInContainerState,
  type RunningContainerSession,
} from '../../stores/runInContainerStore';
import { sessionsStore, useRailEntries } from '../../stores/sessionsStore';
import { workspacesStore } from '../../stores/workspacesStore';

/**
 * The per-workspace "Run in a sandbox" switch under Defaults. The View is the
 * approved design and takes everything as props; the Section connects it to the
 * hub workspace feed, GET /api/sandboxes, the session list, and
 * PATCH /api/workspaces/:id.
 */

const SWITCH_ID = 'run-in-container';
const HELP_ID = 'run-in-container-help';
const STATUS_ID = 'run-in-container-status';
const PICKER_ID = 'run-in-container-provider';
const CONTAINER = 'container';

function providerName(provider: SandboxProviderSummary): string {
  return provider.label ?? provider.id;
}

/** A known id stays; anything else (unset, or the host's 'default') shows the first available backend, which is what the host picks. */
function pickerValue(providers: readonly SandboxProviderSummary[], wanted: string | undefined): string {
  if (providers.some((provider) => provider.id === wanted)) return wanted ?? '';
  return (providers.find((provider) => provider.available) ?? providers[0])?.id ?? '';
}

/** Which backend the next switch-on uses; only drawn when the host registers more than one. */
function SandboxPicker({
  providers,
  selected,
  disabled,
  onSelect,
}: {
  providers: readonly SandboxProviderSummary[];
  selected: string;
  disabled: boolean;
  onSelect: (provider: string) => void;
}) {
  const t = useT();
  const chosen = providers.find((provider) => provider.id === selected);
  return (
    <div className="flex basis-full flex-col gap-1">
      <label htmlFor={PICKER_ID} className="text-sm font-medium text-po-text">
        {t('webDashboard.settings.container.provider', 'Sandbox')}
      </label>
      <Select value={selected} disabled={disabled} onValueChange={onSelect}>
        <SelectTrigger id={PICKER_ID} data-testid="run-in-container-provider" className="w-full text-sm sm:w-72">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {providers.map((provider) => (
            <SelectItem key={provider.id} value={provider.id} disabled={!provider.available}>
              {provider.available
                ? providerName(provider)
                : t('webDashboard.settings.container.providerUnavailable', '{name} (not available)', {
                    name: providerName(provider),
                  })}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {chosen !== undefined && !chosen.available && chosen.reason !== undefined ? (
        <p className="text-sm leading-relaxed text-po-dim">{chosen.reason}</p>
      ) : null}
    </div>
  );
}

/** The status line under the help text: silent when off, a calm reason when unavailable, red only on failure. */
function ContainerStatus({ state, onRetry }: { state: RunInContainerState; onRetry: () => void }) {
  const t = useT();
  switch (state.kind) {
    case 'off':
      return null;
    case 'on':
      return (
        <p id={STATUS_ID} className="basis-full text-sm leading-relaxed text-po-dim">
          {t(
            'webDashboard.settings.container.on',
            'On. New sessions start in the sandbox. Sessions already running stay on this computer until they close. Run',
          )}{' '}
          {/* no-untranslated-jsx: ignore - slash command name */}
          <code className="font-mono">/po-sandbox</code>{' '}
          {t('webDashboard.settings.container.onCheck', 'in a session to check where it runs.')}
        </p>
      );
    case 'unavailable':
      return (
        <p
          id={STATUS_ID}
          data-testid="run-in-container-unavailable"
          className="basis-full rounded-md border border-po-border-soft bg-po-deep px-3 py-2 text-sm leading-relaxed text-po-text"
        >
          {t('webDashboard.settings.container.unavailable', 'Not available on this computer right now.')} {state.reason}
        </p>
      );
    case 'on-unavailable':
      return (
        <p
          id={STATUS_ID}
          data-testid="run-in-container-paused"
          className="basis-full rounded-md border border-po-border-soft bg-po-deep px-3 py-2 text-sm leading-relaxed text-po-text"
        >
          {t('webDashboard.settings.container.paused', 'Sandboxed sessions are paused on this computer.')}{' '}
          {state.reason} {t('webDashboard.settings.container.pausedEnd', 'New sessions cannot start until it is back.')}
        </p>
      );
    case 'starting':
    case 'stopping':
      return (
        <p id={STATUS_ID} className="flex basis-full items-center gap-2 text-sm leading-relaxed text-po-dim">
          <Spinner
            label={
              state.kind === 'starting'
                ? t('webDashboard.settings.container.startingLabel', 'Starting the sandbox')
                : t('webDashboard.settings.container.stoppingLabel', 'Stopping the sandbox')
            }
          />
          {state.kind === 'starting'
            ? t('webDashboard.settings.container.starting', 'Starting the sandbox…')
            : t(
                'webDashboard.settings.container.stopping',
                'Stopping the sandbox and moving sessions back to this computer…',
              )}
        </p>
      );
    case 'error':
      return (
        <div
          id={STATUS_ID}
          role="alert"
          data-testid="run-in-container-error"
          className="flex basis-full flex-col items-start gap-2 rounded-md border border-po-edge-red bg-po-tint-red px-3 py-2 sm:flex-row sm:items-center sm:gap-3"
        >
          <p className="flex min-w-0 flex-1 items-start gap-2 text-sm leading-relaxed text-po-text">
            <AlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-po-red" />
            {/* A reason that already names Help mode keeps its own next step. */}
            <span>
              {state.message.includes('Help mode')
                ? state.message
                : t(
                    'webDashboard.settings.container.troubleshoot',
                    '{message} Turn on Help mode and ask Po to troubleshoot the sandbox.',
                    {
                      message: state.message,
                    },
                  )}
            </span>
          </p>
          <Button variant="outline" size="xs" data-testid="run-in-container-retry" onClick={onRetry}>
            {t('webDashboard.settings.container.retry', 'Try again')}
          </Button>
        </div>
      );
  }
}

/** The dialogs have no trigger, so closing hands focus back to the switch explicitly. */
export function returnFocusTo(target: RefObject<HTMLButtonElement | null>) {
  return (event: Event) => {
    event.preventDefault();
    target.current?.focus();
  };
}

interface ConfirmProps {
  workspaceName: string;
  returnFocus: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: () => void;
}

function ConfirmOnDialog({ workspaceName, returnFocus, onCancel, onConfirm }: ConfirmProps) {
  const t = useT();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent data-testid="run-in-container-confirm-on" onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <DialogHeader className="flex-col items-start gap-1">
          <DialogTitle>
            {t('webDashboard.settings.container.confirmOnTitle', 'Run {name} in a sandbox?', { name: workspaceName })}
          </DialogTitle>
          <DialogDescription>
            {t(
              'webDashboard.settings.container.confirmOnDescription',
              'New sessions in this workspace will start inside a sandbox on this computer.',
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <p className="text-base leading-relaxed text-po-text">
            {t(
              'webDashboard.settings.container.confirmOnSaved',
              'Saved sessions of this workspace move into the sandbox, so you can resume them there.',
            )}
          </p>
          <p className="text-base leading-relaxed text-po-text">
            {t(
              'webDashboard.settings.container.confirmOnRunning',
              'Sessions still running on this computer keep running here. Each one moves when it closes.',
            )}
          </p>
          <p className="text-sm leading-relaxed text-po-dim">
            {t(
              'webDashboard.settings.container.confirmOnData',
              'Conversations and artifacts stay on this computer. Credentials stay with Po on the host.',
            )}
          </p>
        </DialogBody>
        <DialogFooter className="flex-wrap px-3 pb-3 sm:px-4 sm:pb-4">
          <Button variant="outline" data-testid="run-in-container-cancel" onClick={onCancel}>
            {t('webDashboard.settings.container.cancel', 'Cancel')}
          </Button>
          <Button variant="primary" data-testid="run-in-container-confirm" onClick={onConfirm}>
            {t('webDashboard.settings.container.run', 'Run in a sandbox')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RunningSessionList({ sessions }: { sessions: readonly RunningContainerSession[] }) {
  const t = useT();
  return (
    <ul
      aria-label={t('webDashboard.settings.container.runningSessions', 'Running sandboxed sessions')}
      className="flex flex-col divide-y divide-po-border-soft rounded-md border border-po-border-soft"
    >
      {sessions.map((session) => (
        <li key={session.id} className="flex min-w-0 items-center justify-between gap-3 px-3 py-2">
          <span className="min-w-0 truncate text-base text-po-text">{session.name}</span>
          <span className="shrink-0 text-sm text-po-dim first-letter:uppercase">{session.status}</span>
        </li>
      ))}
    </ul>
  );
}

function ConfirmOffDialog({
  workspaceName,
  sessions,
  fromContainer,
  returnFocus,
  onCancel,
  onConfirm,
}: ConfirmProps & { sessions: readonly RunningContainerSession[]; fromContainer: boolean }) {
  const t = useT();
  const running = sessions.length > 0;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onCancel())}>
      <DialogContent data-testid="run-in-container-confirm-off" onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <DialogHeader className="flex-col items-start gap-1">
          <DialogTitle>
            {t('webDashboard.settings.container.confirmOffTitle', 'Stop running {name} in a sandbox?', {
              name: workspaceName,
            })}
          </DialogTitle>
          <DialogDescription>
            {!running
              ? t(
                  'webDashboard.settings.container.confirmOffIdle',
                  'Everything moves back to this computer, and you can resume its sessions here.',
                )
              : sessions.length === 1
                ? t(
                    'webDashboard.settings.container.confirmOffOne',
                    'One session is running in the sandbox. Turning this off stops them, and their current turns are interrupted.',
                  )
                : t(
                    'webDashboard.settings.container.confirmOffMany',
                    '{count} sessions are running in the sandbox. Turning this off stops them, and their current turns are interrupted.',
                    { count: sessions.length },
                  )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {running ? (
            <>
              <RunningSessionList sessions={sessions} />
              <p className="text-base leading-relaxed text-po-text">
                {t(
                  'webDashboard.settings.container.confirmOffThen',
                  'Then everything moves back to this computer, and you can resume those sessions here.',
                )}
              </p>
            </>
          ) : null}
          {fromContainer ? (
            <p data-testid="run-in-container-volume-warning" className="text-sm leading-relaxed text-po-dim">
              {t(
                'webDashboard.settings.container.volumeWarning',
                'Worktrees and git data made inside the container stay in its Docker volume. They do not move back to this computer.',
              )}
            </p>
          ) : null}
          <p className="flex items-start gap-2 rounded-md border border-po-border-soft bg-po-deep px-3 py-2 text-sm leading-relaxed text-po-text">
            <ShieldIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-po-dim" />
            <span>
              {t(
                'webDashboard.settings.container.confirmOffTrust',
                'Switching off means trusting what this workspace produced while it was contained: its files, settings, and conversations.',
              )}
            </span>
          </p>
        </DialogBody>
        <DialogFooter className="flex-wrap px-3 pb-3 sm:px-4 sm:pb-4">
          <Button variant="outline" data-testid="run-in-container-cancel" onClick={onCancel}>
            {t('webDashboard.settings.container.keep', 'Keep in sandbox')}
          </Button>
          {/* Rose (secondary): switching off is the person's own choice, a gentle ask; red stays for real failures. */}
          <Button variant="secondary" data-testid="run-in-container-confirm" onClick={onConfirm}>
            {running
              ? t('webDashboard.settings.container.stopAndMove', 'Stop and move back')
              : t('webDashboard.settings.container.switchOff', 'Switch off')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface RunInContainerViewProps {
  workspaceName: string;
  state: RunInContainerState;
  dialog?: RunInContainerDialog;
  /** Listed by the off dialog; none switches it to the idle copy. */
  runningSessions?: readonly RunningContainerSession[];
  /** Registered backends; the picker appears only when there is more than one. */
  providers?: readonly SandboxProviderSummary[];
  /** The backend the next switch-on uses. */
  selected?: string;
  /** The backend the workspace runs in now, if any. */
  current?: string;
  onSelect?: (provider: string) => void;
  onCheckedChange?: (checked: boolean) => void;
  onRetry?: () => void;
  onCancel?: () => void;
  onConfirm?: () => void;
}

const NONE: readonly RunningContainerSession[] = [];
const NO_PROVIDERS: readonly SandboxProviderSummary[] = [];
const ignore = (): void => undefined;

/**
 * The one row and its confirmations. The switch shows the target while it
 * applies and is described by both the help and the status. Busy stays
 * focusable (aria-disabled) so a closing dialog can still hand focus back to
 * it; unavailable is natively disabled because nothing here can change it.
 */
export function RunInContainerView({
  workspaceName,
  state,
  dialog,
  runningSessions = NONE,
  providers = NO_PROVIDERS,
  selected,
  current,
  onSelect = ignore,
  onCheckedChange = ignore,
  onRetry = ignore,
  onCancel = ignore,
  onConfirm = ignore,
}: RunInContainerViewProps) {
  const t = useT();
  const switchRef = useRef<HTMLButtonElement>(null);
  const checked = state.kind === 'on' || state.kind === 'starting' || state.kind === 'on-unavailable';
  const busy = state.kind === 'starting' || state.kind === 'stopping';
  const disabled = state.kind === 'unavailable' || state.kind === 'on-unavailable';
  const described = state.kind === 'off' ? HELP_ID : `${HELP_ID} ${STATUS_ID}`;
  return (
    <SettingsSection data-testid="run-in-container">
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('webDashboard.settings.container.title', 'Where sessions run')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t('webDashboard.settings.container.description', 'Applies to new sessions in this workspace.')}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <SettingsCard>
        <SettingsRow
          data-state={state.kind}
          changed={state.kind === 'on' || state.kind === 'on-unavailable'}
          className="items-start"
        >
          <SettingsRowText className="gap-1">
            <SettingsRowTitle className="flex min-h-6 items-center">
              <label htmlFor={SWITCH_ID}>{t('webDashboard.settings.container.run', 'Run in a sandbox')}</label>
            </SettingsRowTitle>
            <SettingsRowDescription id={HELP_ID}>
              {t(
                'webDashboard.settings.container.help',
                'New sessions run inside a sandbox on this computer. Sandboxed workspaces do not participate in repository reporting; saved approvals are not cleared. Conversations and artifacts stay here, and credentials stay with Po on the host. To set it up, turn on Help mode and ask Po.',
              )}
            </SettingsRowDescription>
          </SettingsRowText>
          {/* ponytail: Switch has no tone prop and is always jade, which fits Po's own work here; add a tone prop to the shared Switch if a rose preference switch is ever needed. */}
          <Switch
            ref={switchRef}
            id={SWITCH_ID}
            data-testid="run-in-container-switch"
            checked={checked}
            disabled={disabled}
            aria-disabled={busy || undefined}
            aria-busy={busy || undefined}
            aria-describedby={described}
            onCheckedChange={(next) => (busy ? undefined : onCheckedChange(next))}
            className="mt-1 aria-disabled:pointer-events-none aria-disabled:opacity-40"
          />
          {providers.length > 1 ? (
            <SandboxPicker
              providers={providers}
              selected={pickerValue(providers, checked ? current : selected)}
              disabled={checked || busy}
              onSelect={onSelect}
            />
          ) : null}
          <ContainerStatus state={state} onRetry={onRetry} />
        </SettingsRow>
      </SettingsCard>
      {dialog === 'on' ? (
        <ConfirmOnDialog
          workspaceName={workspaceName}
          returnFocus={switchRef}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      ) : null}
      {dialog === 'off' ? (
        <ConfirmOffDialog
          workspaceName={workspaceName}
          sessions={runningSessions}
          fromContainer={current === CONTAINER}
          returnFocus={switchRef}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      ) : null}
    </SettingsSection>
  );
}

/** Connected to the live workspace feed; renders nothing until the hub lists the workspace. */
export function RunInContainerSection({ repository }: { repository: SettingsRepository }) {
  const workspaceId = repository.id;
  const workspace = useStore(workspacesStore, (state) => state.byId[workspaceId]);
  const local = useStore(runInContainerStore(workspaceId));
  const sessions = useRailEntries();
  const order = useStore(sessionsStore, (state) => state.order);
  const sandboxes = useStore(sandboxProvidersStore());
  useEffect(() => {
    void loadSandboxProviders();
  }, []);
  if (workspace === undefined) return null;
  const state = runInContainerStateOf(workspace, local);
  return (
    <RunInContainerView
      workspaceName={repository.name}
      state={state}
      dialog={local.dialog}
      runningSessions={
        local.dialog === 'off' ? runningContainerSessions(sessions, order, workspaceId, Date.now()) : NONE
      }
      providers={sandboxes.providers}
      selected={local.selected ?? sandboxes.defaultId}
      current={workspace.sandbox ?? undefined}
      onSelect={(provider) => selectSandbox(workspaceId, provider)}
      onCheckedChange={(checked) => askRunInContainer(workspaceId, checked)}
      onRetry={() => void retryRunInContainer(workspaceId)}
      onCancel={() => cancelRunInContainer(workspaceId)}
      onConfirm={() => void confirmRunInContainer(workspaceId)}
    />
  );
}
