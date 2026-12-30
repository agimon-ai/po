import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { t, useT, useLocale } from '@agimon-ai/po-core/web';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  AgentAvatar,
  Button,
  CloseIcon,
  Dot,
  GridIcon,
  PickerList,
  PuzzleIcon,
  SheetDescription,
  SheetTitle,
  SlidersIcon,
  SparklesIcon,
  Spinner,
  Switch,
  UserIcon,
} from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { Link, useNavigate } from '@tanstack/react-router';
import { type ComponentType, Fragment, type ReactNode, useEffect, useState } from 'react';

import { OrganizationChartLink } from '../../components/OrganizationChartLink';
import { PluginSurface } from '../../components/PluginSurface';
import { SheetRecovery } from '../../components/SwitchRecovery';
import type { Mode, SelectionAxis } from '../../lib/composition';
import { sessionOrgSummary } from '../../lib/orgChartModel';
import { HOST_SLOTS } from '../../lib/pluginRegistry';
import type { AgentInfo, DialogRequest, ModelChoice } from '../../lib/sessionModel';
import { DEFAULT_REPOSITORY_SETTINGS_SECTION } from '../../lib/settingsSections';
import { useRoom } from '../../stores/collaborationStore';
import { chartAddress, useCoordinationHosts } from '../../stores/coordinationStore';
import { clearPendingMenu, menuStore } from '../../stores/menuStore';
import { sessionsStore, useActiveSessionMeta } from '../../stores/sessionsStore';
import { cancelDialog, loadModelChoices, sessionStoreFor, useActiveSession } from '../../stores/sessionStore';
import { useAssistantWake } from '../../stores/useAssistantWake';
import { selectWorkspace } from '../../stores/workspacesStore';
import { ConsultPanel, profileAccess } from './ProfileActions';
import {
  askAxis,
  SettingChoices,
  axisChoices,
  axisReplies,
  draftsDomains,
  MODEL_LOADING,
  useModelList,
  ModelExtras,
  modelLabel,
  flipMode,
  pickModel,
  useSessionSelection,
} from './selectionChoices';
import { useSelectionProvenance } from './selectionProvenance';
import { WakePeriodView } from './WakePeriodView';

const browserRequest = browserTransport.fetch.bind(browserTransport);

/**
 * Where an assistant or coordinator session sits in its organization, with a way to its decision controls.
 * Rendered outside the offline fieldset so the link stays usable while the last confirmed topology is shown.
 */
export function AssistantRoleSummary({
  id,
  workspaceId,
  onNavigate,
}: {
  id: string;
  workspaceId: string;
  onNavigate?: () => void;
}) {
  const t = useT();
  const address = chartAddress(workspaceId, id);
  const hosts = useCoordinationHosts([], address.host);
  const summary = sessionOrgSummary(hosts, address.workspace, address.session ?? id);
  const workspace =
    hosts.flatMap((host) => host.workspaces).find((candidate) => candidate.id === address.workspace)?.name ??
    address.workspace;
  const role =
    summary === undefined
      ? undefined
      : summary.role === 'home-coordinator'
        ? t('webDashboard.assistantRole.home', 'Home coordinator')
        : summary.role === 'workspace-coordinator'
          ? t('webDashboard.assistantRole.coordinator', 'Coordinator of {workspace}', { workspace })
          : t('webDashboard.assistantRole.member', 'Member of {workspace}', { workspace });
  return (
    <section
      data-testid="assistant-role-summary"
      aria-label={t('webDashboard.assistantRole.label', 'Assistant role')}
      className="grid gap-1 border-b border-po-border-soft px-5 py-3 text-sm"
    >
      {role === undefined ? null : <p className="font-medium text-po-hi">{role}</p>}
      {summary?.decisionBoundaryPreview === undefined ? null : (
        <p className="truncate text-po-dim">{summary.decisionBoundaryPreview}</p>
      )}
      <OrganizationChartLink
        restoreFocus
        search={{ ...address, view: 'canvas' }}
        onClick={() => onNavigate?.()}
        className="inline-flex min-h-11 items-center gap-1 text-po-blue underline-offset-2 hover:underline focus-visible:ring-2 sm:min-h-9"
      >
        {t('webDashboard.assistantRole.editDecisionControls', 'Edit decision controls in organization chart')}
        <span aria-hidden>→</span>
      </OrganizationChartLink>
    </section>
  );
}

function SessionWakePeriod({ id, profile }: { id: string; profile: string }) {
  const t = useT();
  const wake = useAssistantWake(browserRequest, id, profile);
  if (!wake.settings) return null;
  return (
    <WakePeriodView
      summary={wake.summary}
      help={
        wake.inheritedLabel && wake.inheritedSource === 'Profile'
          ? t('webDashboard.wake.helpInherited', '15 minutes to 7 days. Your profile uses {period}.', {
              period: wake.inheritedLabel,
            })
          : t('webDashboard.wake.help', '15 minutes to 7 days.')
      }
      minutes={wake.minutes}
      override={wake.settings.overrideMs !== undefined}
      busy={wake.busy}
      error={wake.error}
      save={wake.save}
    />
  );
}

function rowLabel(name: string): string {
  switch (name) {
    case 'preset':
      return t('webDashboard.selection.preset', 'Preset');
    case 'profile':
      return t('webDashboard.selection.agent', 'Agent');
    case 'domains':
      return t('webDashboard.selection.domains', 'Domains');
    default:
      return name;
  }
}
const ROW_ICON: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  preset: SlidersIcon,
  profile: UserIcon,
  domains: GridIcon,
};

function Row({
  disabled,
  value,
  icon: Icon,
  label,
  summary,
  origin,
  hint,
  children,
}: {
  disabled?: boolean;
  value: string;
  icon: ComponentType<{ className?: string }>;
  label: string;
  summary: ReactNode;
  origin?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <AccordionItem disabled={disabled} value={value} data-testid={`settings-${value}`}>
      <AccordionTrigger
        data-testid={`settings-${value}-toggle`}
        className="min-w-0 gap-3 px-5 py-3.5 text-base hover:bg-po-panel/40 hover:text-po-hi focus-visible:bg-po-panel/40 focus-visible:text-po-hi"
      >
        <span aria-hidden className="inline-flex shrink-0 text-po-dim">
          <Icon className="size-4" />
        </span>
        <span className="w-20 shrink-0 text-sm text-po-dim first-letter:uppercase">{label}</span>
        <span className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden font-medium text-po-hi">{summary}</span>
        {origin ? (
          <span data-testid={`settings-${value}-origin`} className="shrink-0 text-sm font-normal text-po-dim">
            {origin}
          </span>
        ) : null}
      </AccordionTrigger>
      <Hint text={hint} />
      <AccordionContent className="px-3 pb-3">{children}</AccordionContent>
    </AccordionItem>
  );
}

function Hint({ text }: { text?: string }) {
  return text ? (
    <p role="status" className="px-5 pb-2 text-sm text-po-green">
      <Dot tone="green" size="sm" aria-hidden className="mr-2 motion-safe:animate-pulse" />
      {text}
    </p>
  ) : null;
}

function Asking({ what }: { what: string }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2 px-2.5 py-2 text-base text-po-dim">
      <Spinner className="size-3" />{' '}
      {t('webDashboard.selection.asking', 'Asking the session for {name}…', { name: what })}
    </div>
  );
}

/** The axis's claimed dialog drawn inline; until it arrives, a quiet wait. */
function AxisChoices({
  name,
  dialog,
  values,
  multiple,
}: {
  name: string;
  dialog: DialogRequest | null;
  values: readonly string[];
  multiple: boolean;
}) {
  const t = useT();
  const error = useActiveSession((state) => state.dialogError);
  if (dialog === null) return <Asking what={rowLabel(name).toLowerCase()} />;
  const { title, items, selected } = axisChoices(name, dialog, values, multiple);
  return (
    <PickerList
      label={title}
      data-testid="dialog"
      data-dialog-method={dialog.method}
      data-dialog-menu={name}
      items={items}
      value={selected}
      multiple={multiple}
      filterPlaceholder={t('webDashboard.selection.filter', 'Filter {what}', { what: title.toLowerCase() })}
      footer={error ? <p role="alert">{t('sessionSwitch.answer', 'Couldn’t send the answer. Try again.')}</p> : null}
      {...axisReplies(dialog)}
    />
  );
}

/** Asks for the model list once the row opens, as the popup does. */
export function ModelChoices({
  agent,
  models,
  levels,
  fastMode,
}: {
  agent: AgentInfo | null;
  models: ModelChoice[];
  levels: string[];
  fastMode: boolean;
}) {
  const t = useT();
  const pinned = useActiveSession((state) => state.pinnedModels);
  const list = useModelList(agent, models, pinned);
  useEffect(() => {
    loadModelChoices();
  }, []);
  return (
    <PickerList
      label={t('webDashboard.selection.model', 'Model')}
      data-testid="model-popup"
      filterable
      items={list.items}
      value={agent ? [`${agent.provider}/${agent.model}`] : []}
      filterPlaceholder={t('webDashboard.selection.filterModels', 'Filter models')}
      filterProps={{ 'data-testid': 'model-filter', onInput: list.onInput }}
      loading={MODEL_LOADING}
      onSelect={(value) => {
        if (!list.toggle(value)) pickModel(models, value);
      }}
      footer={
        <>
          <ModelExtras agent={agent} levels={levels} fastMode={fastMode} />
          <div className="border-t border-po-border-soft px-3 py-1">
            <Link
              to="/settings/$section"
              params={{ section: 'providers' }}
              hash="chat-models"
              data-testid="manage-chat-model-providers"
              className="inline-flex min-h-11 w-full items-center text-sm font-medium text-po-green underline-offset-4 hover:underline"
            >
              {t('webDashboard.selection.manageChatModelProviders', 'Manage chat model providers')}
            </Link>
          </div>
        </>
      }
    />
  );
}

/**
 * Modes are used often, so they sit open rather than behind a row: one switch per mode,
 * flipped in a click. A mode that lives in Activity opens it instead, and one that cannot be
 * driven from here says why. A mode that asks something on the way shows its question in a card
 * under its own row; a question no switch here asked for, such as one from a shortcut, sits below.
 */
function ModeSwitches({
  modes,
  dialog,
  blocked,
  hint,
}: {
  modes: readonly Mode[];
  dialog: DialogRequest | null;
  blocked: boolean;
  hint: (axis: string) => string;
}) {
  const t = useT();
  // The mode whose switch was flipped last, so its question opens beneath it.
  const [asking, setAsking] = useState<string | null>(null);
  const [lastDialogId, setLastDialogId] = useState(dialog?.id ?? null);
  if ((dialog?.id ?? null) !== lastDialogId) {
    setLastDialogId(dialog?.id ?? null);
    // Answered or withdrawn: a later question is not this switch's unless it is flipped again.
    if (dialog === null) setAsking(null);
  }
  if (modes.length === 0) return null;
  const question =
    dialog === null ? null : (
      <div
        data-testid="mode-question"
        className="ml-9 mr-2 mt-1 mb-2 rounded-lg border border-po-border-soft bg-po-panel p-1"
      >
        <AxisChoices key={dialog.id} name="mode" dialog={dialog} values={[]} multiple={false} />
      </div>
    );
  const askedHere = modes.some((mode) => mode.id === asking);
  return (
    <section
      aria-labelledby="settings-modes-heading"
      data-testid="settings-modes"
      className="flex flex-col gap-1 border-b border-po-border-soft px-3 py-3"
    >
      <h3 id="settings-modes-heading" className="px-2 pb-1 text-sm text-po-dim">
        {t('webDashboard.selection.modes', 'Modes')}
      </h3>
      {modes.map((mode) => {
        const unavailable = mode.availability === 'unavailable';
        const on = mode.availability === 'on';
        const note = unavailable
          ? mode.unavailableReason || t('webDashboard.selection.modeUnavailable', 'Unavailable in this session')
          : on
            ? mode.detail
            : '';
        const id = `settings-mode-${mode.id}`;
        const Icon = mode.icon ?? PuzzleIcon;
        return (
          <Fragment key={mode.id}>
            <div
              data-testid={`mode-${mode.name}`}
              data-availability={mode.availability}
              className="flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors hover:bg-po-panel/50"
            >
              <Icon aria-hidden className={on ? 'size-4 shrink-0 text-po-green' : 'size-4 shrink-0 text-po-dim'} />
              <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer flex-col">
                <span
                  className={
                    on
                      ? 'text-base font-medium text-po-hi first-letter:uppercase'
                      : 'text-base text-po-text first-letter:uppercase'
                  }
                >
                  {mode.name}
                </span>
                {note ? (
                  <span data-testid={`mode-note-${mode.name}`} className="truncate text-sm text-po-dim" title={note}>
                    {note}
                  </span>
                ) : null}
              </label>
              <Switch
                id={id}
                checked={on}
                disabled={blocked || unavailable}
                aria-label={
                  on
                    ? t('webDashboard.selection.modeOn', '{name} on', { name: mode.name })
                    : t('webDashboard.selection.modeOff', '{name} off', { name: mode.name })
                }
                onCheckedChange={() => {
                  setAsking(mode.id);
                  void flipMode(mode);
                }}
              />
            </div>
            <Hint text={hint('mode:' + mode.id)} />
            {asking === mode.id ? question : null}
          </Fragment>
        );
      })}
      {askedHere ? null : question}
    </section>
  );
}

/**
 * The session's choices as a side panel: one collapsible row per axis, every current choice
 * readable while collapsed. The same commands, claimed dialogs and RPCs as the selection bar.
 * Mount it only while shown: unmounting withdraws any question it still has open.
 */
export function SessionSettings({
  onClose,
  wakeRow,
  inSheet = false,
}: {
  onClose: () => void;
  wakeRow?: ReactNode;
  inSheet?: boolean;
}) {
  const {
    activeId,
    selection,
    axes,
    modes,
    agent,
    stats,
    models,
    fastMode,
    thinkingLevels,
    pendingMenu,
    change,
    offline,
    hint: readHint,
    builtin,
    originValue,
    profileIdentity,
    dialogFor,
    sessionCost,
    agentCost,
  } = useSessionSelection();
  const t = useT();
  const [expanded, setExpanded] = useState<string[]>([]);
  const [modelOpen, setModelOpen] = useState(false);
  const meta = useActiveSessionMeta();
  const room = useRoom(activeId);
  const access = profileAccess(activeId, room);
  const canInteract = meta?.canInteract === true;
  const navigate = useNavigate();
  const workspaceId = meta?.summary.workspaceId;
  const provenance = useSelectionProvenance(workspaceId);
  // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
  const isAssistant = meta?.summary.bot !== undefined;
  const isCoordinator = meta?.summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
  const isAssistantSession = meta !== undefined && (isAssistant || isCoordinator);
  // Closing the panel withdraws a question it asked, as closing the bar's popover does, so no
  // claimed dialog is left unanswered with nothing on screen to answer it.
  useEffect(
    () => () => {
      const { claimed, pending } = menuStore.state;
      const dialog = sessionStoreFor(sessionsStore.state.activeId).state.dialog;
      const activeId = sessionsStore.state.activeId;
      if (
        activeId !== null &&
        sessionsStore.state.byId[activeId]?.canInteract === true &&
        claimed !== null &&
        dialog?.id === claimed.dialogId
      )
        cancelDialog(dialog.id);
      if (pending !== null) clearPendingMenu();
    },
    [],
  );

  const rows: SelectionAxis[] = [
    {
      name: 'preset',
      command: 'preset',
      values: selection.preset ? [selection.preset] : [],
      emptyLabel: t('webDashboard.selection.notSet', 'Not set'),
      multi: false,
    },
    ...axes,
  ];
  const locale = useLocale();
  const grouped = new Map<string, Set<string>>();
  const details = new Map<string, string>();
  for (const [axis, label] of [
    ...modes.map(({ id, name }) => ['mode:' + id, name.charAt(0).toLocaleUpperCase(locale) + name.slice(1)] as const),
    ...rows.map((row) => [row.name, rowLabel(row.name)] as const),
    ['model', t('webDashboard.selection.model', 'Model')] as const,
  ]) {
    details.set(
      axis,
      readHint(axis, (phase) => {
        const labels = grouped.get(phase) ?? new Set<string>();
        labels.add(label);
        grouped.set(phase, labels);
      }),
    );
  }
  const hint = (axis: string) => details.get(axis) ?? '';
  const announcement = Array.from(grouped, ([phase, labels]) => {
    const settings = new Intl.ListFormat(locale).format(labels);
    switch (phase) {
      case 'waiting':
        return t('sessionSwitch.waitingSettings', '{settings} will update after this step.', { settings });
      case 'confirming':
        return t('sessionSwitch.confirmingSettings', 'Confirming {settings}…', { settings });
      case 'back':
        return t('sessionSwitch.revertingSettings', 'Switching back: {settings}…', { settings });
      default:
        return t('sessionSwitch.applyingSettings', 'Updating {settings}…', { settings });
    }
  }).join(' ');
  // An axis row is open while its question is out or its answer is on screen; the server asks one at a time.
  const asking = rows.find((row) => pendingMenu === row.name || dialogFor(row.name) !== null)?.name;
  const modeDialog = dialogFor('mode');
  const open = [...expanded, ...(asking === undefined ? [] : [asking]), ...(modelOpen ? ['model'] : [])];

  const settle = (name: string): void => {
    const dialog = dialogFor(name);
    if (dialog !== null) cancelDialog(dialog.id);
    else if (pendingMenu === name) clearPendingMenu();
  };
  const toggle = (next: string[]): void => {
    setExpanded(next.filter((name) => !!builtin(name)));
    for (const name of open.filter((item) => !next.includes(item))) {
      if (name === 'model') setModelOpen(false);
      else if (!builtin(name)) settle(name);
    }
    for (const name of next.filter((item) => !open.includes(item))) {
      if (name === 'model') setModelOpen(true);
      else if (!builtin(name)) {
        const row = rows.find((item) => item.name === name);
        if (row === undefined || row.name === 'profile') continue;
        if (asking !== undefined) settle(asking);
        askAxis(row.name, row.command);
      }
    }
  };

  const percent = stats?.contextPercent == null ? null : Math.round(stats.contextPercent);
  const sessionName = meta?.summary.name?.trim() || agent?.sessionName?.trim() || '';
  const title = t('webDashboard.sessionSettings.title', 'Session settings');
  const scope = sessionName
    ? t('webDashboard.sessionSettings.scopeNamed', 'For {name} · Only this session', { name: sessionName })
    : t('webDashboard.sessionSettings.scope', 'Only this session');

  if (!canInteract) return null;

  const content = (
    <>
      <div className="flex min-h-14 shrink-0 items-center gap-2 border-b border-po-border-soft px-5 py-2.5">
        <div className="min-w-0 flex-1">
          {inSheet ? (
            <>
              <SheetTitle>{title}</SheetTitle>
              <SheetDescription data-testid="session-settings-scope" className="truncate leading-normal">
                {scope}
              </SheetDescription>
            </>
          ) : (
            <>
              <h2 className="truncate text-lg font-semibold text-po-hi">{title}</h2>
              <p data-testid="session-settings-scope" className="truncate text-sm text-po-dim">
                {scope}
              </p>
            </>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('webDashboard.sessionSettings.hide', 'Hide session settings')}
          data-testid="session-settings-close"
          onClick={onClose}
          className="shrink-0 text-po-dim"
        >
          <CloseIcon className="size-4" />
        </Button>
      </div>

      {/* What this session has used, read at a glance before any choice. */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-po-border-soft px-5 py-4">
        <div className="flex items-baseline justify-between text-sm">
          <span className="text-po-dim">{t('webDashboard.sessionSettings.context', 'Context')}</span>
          <span data-testid="settings-context" className="text-po-text">
            {percent === null
              ? t('webDashboard.sessionSettings.notReported', 'Not reported yet')
              : t('webDashboard.sessionSettings.percentUsed', '{percent}% used', { percent })}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-po-panel">
          <div className="h-full rounded-full bg-po-green" style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
        </div>
        {sessionCost === null ? null : (
          <p data-testid="settings-cost" className="text-sm text-po-dim">
            {agentCost > 0
              ? t('webDashboard.sessionSettings.costWithAgents', '{cost} this session, agents included', {
                  cost: `$${(sessionCost + agentCost).toFixed(2)}`,
                })
              : t('webDashboard.sessionSettings.cost', '{cost} this session', {
                  cost: `$${(sessionCost + agentCost).toFixed(2)}`,
                })}
          </p>
        )}
      </div>

      <div
        className={
          inSheet
            ? 'min-h-0 flex-1 overflow-y-auto pb-[max(0.75rem,env(safe-area-inset-bottom))]'
            : 'min-h-0 flex-1 overflow-y-auto'
        }
      >
        {offline ? (
          <p role="status" className="px-5 py-2 text-sm text-po-dim">
            {t('sessionSwitch.offline', 'Offline. Reconnect to change settings.')}
          </p>
        ) : null}
        {activeId && change?.phase === 'failed' && (change.held || change.retryable || change.compactionFailed) ? (
          <SheetRecovery sessionId={activeId} change={change} />
        ) : null}
        <p role="status" aria-atomic="true" className="px-5 pt-4 text-sm text-po-dim empty:pt-0">
          {announcement}
        </p>
        <ModeSwitches hint={hint} blocked={offline} key={`modes:${activeId}`} modes={modes} dialog={modeDialog} />
        {activeId && workspaceId !== undefined && isAssistantSession ? (
          <AssistantRoleSummary key={activeId} id={activeId} workspaceId={workspaceId} onNavigate={onClose} />
        ) : null}
        <fieldset disabled={offline} className="min-w-0">
          {wakeRow ??
            (activeId ? <SessionWakePeriod key={activeId} id={activeId} profile={selection.profile ?? ''} /> : null)}
          {room && access.consult ? (
            <ConsultPanel
              key={JSON.stringify([activeId, room.actorId, room.audienceRevision, room.participationRevision])}
              room={room}
            />
          ) : null}
          {(!access.handoff || !builtin('profile')) && (
            <p className="px-5 py-2 text-sm text-po-dim">
              Change default assistant unavailable ·{' '}
              {access.cloud
                ? meta?.summary.profile
                  ? 'The profile is pinned to this Cloud session.'
                  : 'Shared Cloud rooms cannot adopt a personal profile.'
                : 'Only the owner of an unpinned Node session can switch with the assistant on.'}
            </p>
          )}
          <Accordion type="multiple" value={open} onValueChange={toggle}>
            {rows.map((row) => {
              const direct = builtin(row.name);
              const locked = row.name === 'profile' && (!access.handoff || !direct);
              const { values, emptyLabel: empty } = row;
              return (
                <Row
                  key={row.name}
                  disabled={locked}
                  value={row.name}
                  hint={hint(row.name)}
                  icon={ROW_ICON[row.name] ?? SlidersIcon}
                  label={rowLabel(row.name)}
                  origin={values.length === 0 ? undefined : provenance(row.name, originValue(row.name, row.multi))}
                  summary={
                    <>
                      {row.name === 'profile' && values[0] !== undefined && values[0] !== 'None' ? (
                        <AgentAvatar name={values[0]} image={profileIdentity?.icon} size="sm" />
                      ) : null}
                      <span className="min-w-0 truncate first-letter:uppercase">{values[0] ?? empty}</span>
                      {values.length > 1 ? (
                        <span className="shrink-0 font-normal text-po-dim">+{values.length - 1}</span>
                      ) : null}
                    </>
                  }
                >
                  {locked ? null : direct && expanded.includes(row.name) ? (
                    <SettingChoices
                      key={activeId}
                      axis={direct}
                      onProfilePick={() => setExpanded((items) => items.filter((name) => name !== 'profile'))}
                    />
                  ) : asking === row.name ? (
                    <AxisChoices
                      key={`${activeId}:${dialogFor(row.name)?.id ?? 'asking'}`}
                      name={row.name}
                      dialog={dialogFor(row.name)}
                      values={values.length === 0 && !row.multi ? [empty] : values}
                      multiple={draftsDomains(row.name, row.command, row.multi)}
                    />
                  ) : null}
                </Row>
              );
            })}

            <Row
              value="model"
              hint={hint('model')}
              icon={SparklesIcon}
              label={t('webDashboard.selection.model', 'Model')}
              summary={
                <>
                  <span className="min-w-0 truncate">
                    {/* A literal model id keeps its own spelling; a shared model reads by its name. */}
                    {agent === null
                      ? t('webDashboard.sessionSettings.notReported', 'Not reported yet')
                      : agent.provider.startsWith('shared-')
                        ? modelLabel(agent, models)
                        : agent.model}
                  </span>
                  {agent?.thinkingLevel ? (
                    <span className="shrink-0 font-normal text-po-dim">· {agent.thinkingLevel}</span>
                  ) : null}
                </>
              }
            >
              {modelOpen ? (
                <ModelChoices
                  key={activeId}
                  agent={agent}
                  models={models}
                  levels={thinkingLevels}
                  fastMode={fastMode}
                />
              ) : null}
            </Row>
          </Accordion>
        </fieldset>
        <PluginSurface slot={HOST_SLOTS.selectionBar} sessionId={activeId} />
        {workspaceId === undefined ? null : (
          <div className="flex justify-end px-5 py-3">
            <Button
              variant="link"
              size="sm"
              data-testid="session-settings-workspace-defaults"
              className="text-sm text-po-green"
              onClick={() => {
                selectWorkspace(workspaceId);
                void navigate({
                  to: '/settings/$section',
                  params: { section: DEFAULT_REPOSITORY_SETTINGS_SECTION },
                  search: { workspace: workspaceId },
                });
              }}
            >
              {t('webDashboard.sessionSettings.workspaceDefaults', 'Workspace defaults')} →
            </Button>
          </div>
        )}
      </div>
    </>
  );

  if (inSheet) {
    return (
      <div
        data-testid="session-settings"
        className="flex min-h-0 w-full flex-1 flex-col bg-po-rail font-sans text-po-text"
      >
        {content}
      </div>
    );
  }

  return (
    <section
      aria-label={t('webDashboard.sessionSettings.label', 'Session settings')}
      data-testid="session-settings"
      className="flex h-full min-h-0 w-full flex-col bg-po-rail font-sans text-po-text"
    >
      {content}
    </section>
  );
}

/** Match the settings sheet, including locally selected models and pending overrides. */
export function ComposerSettingsSummary({
  caption = false,
  open,
  onToggle,
  label,
}: {
  caption?: boolean;
  open?: boolean;
  onToggle?: () => void;
  label: string;
}) {
  const { modes, agent, models } = useSessionSelection();
  const summary = [
    ...modes.filter((mode) => mode.availability === 'on').map((mode) => mode.name),
    agent?.provider.startsWith('shared-') ? modelLabel(agent, models) : agent?.model,
    agent?.thinkingLevel,
  ]
    .filter(Boolean)
    .join(' · ');
  if (caption && !onToggle)
    return summary ? (
      <span title={summary} className="block max-w-full truncate text-xs font-normal text-po-dim">
        {summary}
      </span>
    ) : null;
  return <ComposerSettingsButton label={label} summary={summary} caption={caption} open={open} onToggle={onToggle} />;
}

export function ComposerSettingsButton({
  label,
  summary,
  caption,
  open,
  onToggle,
}: {
  label: string;
  summary: string;
  caption?: boolean;
  open?: boolean;
  onToggle?: () => void;
}) {
  const title = summary ? `${label}: ${summary}` : label;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      title={title}
      aria-label={title}
      aria-haspopup="dialog"
      aria-expanded={open}
      data-state={open ? 'open' : 'closed'}
      data-testid="session-settings-open"
      onClick={onToggle}
      className={`min-w-0 shrink gap-1.5 text-xs font-normal text-po-dim hover:text-po-hi ${caption ? 'h-auto max-w-full justify-start p-0' : 'h-8 min-w-8 px-1.5'} ${open ? 'text-po-green' : ''}`}
    >
      {!caption && <SlidersIcon aria-hidden className="size-4 shrink-0" />}
      <span className="truncate">{summary || (caption ? label : null)}</span>
    </Button>
  );
}
