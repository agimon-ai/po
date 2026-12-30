import { currentLocale, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  buttonVariants,
  ChevronDownIcon,
  Dot,
  cn,
  PickerContent,
  Popover,
  PopoverTrigger,
  Spinner,
} from '@agimon-ai/po-web-components';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { PluginSurface } from '../../components/PluginSurface';
import type { Mode } from '../../lib/composition';
import { HOST_SLOTS } from '../../lib/pluginRegistry';
import type { AgentInfo, DialogRequest, ModelChoice } from '../../lib/sessionModel';
import { useRoom } from '../../stores/collaborationStore';
import { useActiveSessionMeta } from '../../stores/sessionsStore';
import { cancelDialog, loadModelChoices, useActiveSession } from '../../stores/sessionStore';
import { profileAccess } from './ProfileActions';
import {
  askAxis,
  SettingChoices,
  axisChoices,
  axisReplies,
  draftsDomains,
  modeChoices,
  MODEL_LOADING,
  useModelList,
  ModelExtras,
  modelLabel,
  pickMode,
  pickModel,
  useSessionSelection,
} from './selectionChoices';
import { useSelectionProvenance } from './selectionProvenance';

// Category marks carry colour as a label underline; button geometry stays the same.
const AXIS_MARK = 'underline decoration-2 underline-offset-4';
const AXIS_TONE: Readonly<Record<string, string>> = {
  preset: 'decoration-po-blue',
  profile: 'decoration-po-magenta',
  domains: 'decoration-po-violet',
  mode: 'decoration-po-teal',
  model: 'decoration-po-cyan',
};
/** Adapt the agent's string-valued dialog without changing its single-choice replies. */
function AxisMenu({
  menu,
  dialog,
  values = [],
  multiple = false,
}: {
  menu: string;
  dialog: DialogRequest;
  values?: readonly string[];
  multiple?: boolean;
}) {
  const t = useT();
  const error = useActiveSession((state) => state.dialogError);
  const { title, items, selected } = axisChoices(menu, dialog, values, multiple);
  return (
    <PickerContent
      align="start"
      data-testid="dialog"
      data-dialog-method={dialog.method}
      data-dialog-menu={menu}
      title={<span data-testid="dialog-title">{title}</span>}
      meta={
        multiple
          ? t('webDashboard.selection.activeCount', '{count} active', { count: selected.length })
          : values.join(', ') || dialog.title
      }
      items={items}
      value={selected}
      multiple={multiple}
      filterable
      filterPlaceholder={t('webDashboard.selection.filter', 'Filter {what}', {
        what: menu === 'preset' ? t('webDashboard.selection.presets', 'presets') : title.toLowerCase(),
      })}
      {...axisReplies(dialog)}
      footer={error ? <p role="alert">{t('sessionSwitch.answer', 'Couldn’t send the answer. Try again.')}</p> : null}
    />
  );
}

/** Asking an axis still goes through its slash command and claimed dialog. */
function AxisButton({
  name,
  command,
  values,
  multi = false,
  sessionId,
  pending,
  claimedDialog,
  children,
  className,
  origin,
  direct,
  blocked,
  changing,
}: {
  name: string;
  command: string;
  values: readonly string[];
  multi?: boolean;
  sessionId: string | null;
  pending: boolean;
  claimedDialog: DialogRequest | null;
  children: React.ReactNode;
  className: string;
  /** Where the value came from, read in the tooltip so the bar stays compact. */
  origin?: string;
  direct?: 'preset' | 'domains' | 'profile';
  blocked: boolean;
  changing: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const open = !blocked && (direct ? expanded : claimedDialog !== null);
  const domains = draftsDomains(name, command, multi);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (direct) setExpanded(next);
        else if (next) askAxis(name, command);
        if (!next && claimedDialog) cancelDialog(claimedDialog.id);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          data-testid={`axis-${name}`}
          disabled={blocked}
          data-pending={pending}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={
            pending
              ? t('webDashboard.selection.asking', 'Asking the session for {name}…', { name })
              : values.length
                ? t('webDashboard.selection.changeWithValues', 'Change {name}: {values}', {
                    name,
                    values: values.join(', '),
                  }) + (origin ? ` (${origin})` : '')
                : t('webDashboard.selection.change', 'Change {name}', { name })
          }
          className={className}
        >
          {children}
          {changing ? <Dot tone="green" size="sm" aria-hidden className="motion-safe:animate-pulse" /> : null}
          {pending ? (
            <Spinner className="size-3 shrink-0" />
          ) : (
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
          )}
        </Button>
      </PopoverTrigger>
      {direct && open ? (
        <SettingChoices axis={direct} onClose={() => setExpanded(false)} />
      ) : claimedDialog ? (
        <AxisMenu
          key={`${sessionId}:${claimedDialog.id}`}
          menu={name}
          dialog={claimedDialog}
          values={values}
          multiple={domains}
        />
      ) : null}
    </Popover>
  );
}

/** Modes are commands and workspace navigation, not drafted selections. */
function ModesPopup({ modes, onClose }: { modes: Mode[]; onClose: () => void }) {
  const t = useT();
  const { items, active } = modeChoices(modes);
  return (
    <PickerContent
      align="start"
      data-testid="modes-popup"
      title={t('webDashboard.selection.modes', 'Modes')}
      meta={t('webDashboard.selection.onCount', '{count} on', { count: active.length })}
      items={items}
      value={active}
      actions
      filterable
      filterPlaceholder={t('webDashboard.selection.filterModes', 'Filter modes')}
      onSelect={(id) => {
        if (pickMode(modes, id)) onClose();
      }}
    />
  );
}

/** Model choices and their extra controls retain the existing RPC actions. */
export function ModelPopup({
  agent,
  models,
  levels,
  fastMode = false,
  onClose,
}: {
  agent: AgentInfo | null;
  models: ModelChoice[];
  levels: string[];
  fastMode?: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const pinned = useActiveSession((state) => state.pinnedModels);
  const list = useModelList(agent, models, pinned);
  useEffect(() => {
    loadModelChoices();
  }, []);
  return (
    <PickerContent
      align="end"
      data-testid="model-popup"
      title={t('webDashboard.selection.model', 'Model')}
      meta={modelLabel(agent, models)}
      items={list.items}
      value={agent ? [`${agent.provider}/${agent.model}`] : []}
      filterable
      filterPlaceholder={t('webDashboard.selection.filterModels', 'Filter models')}
      filterProps={{ 'data-testid': 'model-filter', onInput: list.onInput }}
      loading={MODEL_LOADING}
      onSelect={(value) => {
        if (!list.toggle(value) && pickModel(models, value)) onClose();
      }}
      footer={
        <>
          <ModelExtras agent={agent} levels={levels} fastMode={fastMode} onThinking={onClose} />
          <div className="border-t border-po-border-soft px-3 py-1">
            <Link
              to="/settings/$section"
              params={{ section: 'providers' }}
              hash="chat-models"
              data-testid="manage-chat-model-providers"
              onClick={onClose}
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
 * Session selection axes use the same popup presentation and trigger geometry. `quiet` drops the
 * per-axis borders for a template that already frames the bar, so borders never nest.
 */
export function SelectionBar({ quiet = false }: { quiet?: boolean } = {}) {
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
    hint,
    builtin,
    offline,
    originValue,
    dialogFor,
    sessionCost,
    agentCost,
  } = useSessionSelection();
  const t = useT();
  const [modeOpen, setModeOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const activeModes = modes.filter((mode) => mode.availability === 'on');
  const modeDialog = dialogFor('mode');
  const meta = useActiveSessionMeta();
  const room = useRoom(activeId);
  const access = profileAccess(activeId, room);
  const canInteract = meta?.canInteract === true;
  const provenance = useSelectionProvenance(meta?.summary.workspaceId);

  const axisClass = cn(
    buttonVariants({ variant: quiet ? 'ghost' : 'outline', size: 'lg' }),
    quiet && 'hover:bg-po-deep',
    'min-w-0 max-w-48 gap-1.5 px-3 font-sans font-medium text-po-text max-sm:min-w-24 max-sm:max-w-28 max-sm:flex-1 max-sm:basis-0 max-sm:shrink',
  );

  if (!canInteract) return null;
  const modeHint = modes
    .map((mode) => hint('mode:' + mode.id))
    .filter(Boolean)
    .join(' · ');
  const captions = offline
    ? [t('sessionSwitch.offline', 'Offline. Reconnect to change settings.')]
    : [hint('preset'), ...axes.map((axis) => hint(axis.name)), modeHint, hint('model')].filter(Boolean);

  return (
    <>
      <footer
        data-testid="selection-bar"
        data-po-region="controls"
        data-pending={selection.pending}
        className="relative flex shrink-0 items-center gap-1.5 overflow-x-auto px-3 pb-3 [scrollbar-width:none] sm:gap-2 sm:px-5 [&::-webkit-scrollbar]:hidden"
      >
        <AxisButton
          name="preset"
          key={activeId}
          changing={!!hint('preset')}
          direct={builtin('preset')}
          blocked={offline}
          command="preset"
          values={selection.preset ? [selection.preset] : []}
          sessionId={activeId}
          pending={pendingMenu === 'preset'}
          claimedDialog={dialogFor('preset')}
          origin={selection.preset ? provenance('preset', originValue('preset')) : undefined}
          className={cn(axisClass, 'max-sm:max-w-24')}
        >
          <span
            data-testid="selection-preset"
            className={cn('min-w-0 truncate', AXIS_MARK, selection.pending ? 'decoration-po-yellow' : AXIS_TONE.preset)}
          >
            {selection.preset || t('webDashboard.selection.preset', 'Preset')}
          </span>
        </AxisButton>

        {axes.map((axis) => (
          <AxisButton
            key={activeId + ':' + axis.name}
            changing={!!hint(axis.name)}
            direct={builtin(axis.name)}
            blocked={offline || (axis.name === 'profile' && (!access.handoff || !builtin('profile')))}
            name={axis.name}
            command={axis.command}
            values={axis.values.length === 0 && !axis.multi ? [axis.emptyLabel] : axis.values}
            multi={axis.multi}
            sessionId={activeId}
            pending={pendingMenu === axis.name}
            claimedDialog={dialogFor(axis.name)}
            className={axisClass}
            origin={axis.values.length === 0 ? undefined : provenance(axis.name, originValue(axis.name, axis.multi))}
          >
            <span
              data-testid={`selection-${axis.name}`}
              className={cn('min-w-0 truncate', AXIS_MARK, AXIS_TONE[axis.name] ?? 'decoration-po-faint')}
            >
              {axis.values[0] ?? axis.emptyLabel}
            </span>
            {axis.values.length > 1 ? (
              <span data-testid={`selection-${axis.name}-more`} className="shrink-0 text-xs">
                +{axis.values.length - 1}
              </span>
            ) : null}
          </AxisButton>
        ))}

        <Popover
          open={!offline && (modeOpen || modeDialog !== null)}
          onOpenChange={(next) => {
            if (next) {
              setModeOpen(true);
              return;
            }
            if (modeDialog) cancelDialog(modeDialog.id);
            setModeOpen(false);
          }}
        >
          <PopoverTrigger asChild>
            <Button
              disabled={offline}
              data-testid="axis-mode"
              title={
                activeModes.length
                  ? t('webDashboard.selection.modesWithValues', 'Modes: {modes}', {
                      modes: activeModes.map((mode) => mode.name).join(', '),
                    })
                  : t('webDashboard.selection.modes', 'Modes')
              }
              className={cn(axisClass, 'max-sm:max-w-24')}
            >
              <span data-testid="modes-summary" className={cn('min-w-0 truncate', AXIS_MARK, AXIS_TONE.mode)}>
                {activeModes[0]?.name ?? t('webDashboard.selection.modes', 'Modes')}
              </span>
              {modeHint ? <Dot tone="green" size="sm" aria-hidden className="motion-safe:animate-pulse" /> : null}
              {activeModes.length > 1 ? <span className="shrink-0 text-xs">+{activeModes.length - 1}</span> : null}
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            </Button>
          </PopoverTrigger>
          {modeDialog ? (
            <AxisMenu key={`${activeId}:${modeDialog.id}`} menu="mode" dialog={modeDialog} />
          ) : modeOpen ? (
            <ModesPopup key={activeId} modes={modes} onClose={() => setModeOpen(false)} />
          ) : null}
        </Popover>

        <PluginSurface slot={HOST_SLOTS.selectionBar} sessionId={activeId} />
        <div className="min-w-0 flex-1 max-sm:hidden" />

        <Popover open={!offline && modelOpen} onOpenChange={setModelOpen}>
          <PopoverTrigger asChild>
            <Button
              disabled={offline}
              data-testid="axis-model"
              title={
                agent
                  ? `${modelLabel(agent, models)}${agent.thinkingLevel ? ` · ${agent.thinkingLevel}` : ''}`
                  : t('webDashboard.selection.modelAndThinking', 'Model and thinking level')
              }
              className={axisClass}
            >
              <span data-testid="agent-model" className={cn('min-w-0 truncate', AXIS_MARK, AXIS_TONE.model)}>
                {agent?.provider.startsWith('shared-')
                  ? (models.find((model) => model.provider === agent.provider && model.id === agent.model)?.name ??
                    agent.model)
                  : (agent?.model ?? t('webDashboard.selection.model', 'Model'))}
              </span>
              {hint('model') ? <Dot tone="green" size="sm" aria-hidden className="motion-safe:animate-pulse" /> : null}
              <span data-testid="agent-thinking" className="shrink-0 text-sm text-po-dim max-sm:hidden">
                {agent?.thinkingLevel ?? ''}
              </span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            </Button>
          </PopoverTrigger>
          {modelOpen ? (
            <ModelPopup
              key={activeId}
              agent={agent}
              models={models}
              levels={thinkingLevels}
              fastMode={fastMode}
              onClose={() => setModelOpen(false)}
            />
          ) : null}
        </Popover>

        <span
          data-testid="top-context"
          title={
            stats?.contextTokens != null && stats.contextWindow != null
              ? t('webDashboard.selection.contextTokens', '{used} of {window} tokens', {
                  used: stats.contextTokens.toLocaleString(currentLocale()),
                  window: stats.contextWindow.toLocaleString(currentLocale()),
                })
              : t('webDashboard.selection.contextPending', 'Context usage, once the session reports it')
          }
          className="shrink-0 text-sm text-po-dim max-sm:hidden"
        >
          {stats?.contextPercent == null
            ? ''
            : t('webDashboard.selection.contextPercent', 'ctx {percent}%', {
                percent: Math.round(stats.contextPercent),
              })}
        </span>
        <span
          data-testid="top-cost"
          title={
            stats === null || sessionCost === null
              ? ''
              : agentCost > 0
                ? t(
                    'webDashboard.selection.costWithAgents',
                    '{session} session + {agents} agents, {tokens} tokens this session',
                    {
                      session: `$${sessionCost.toFixed(2)}`,
                      agents: `$${agentCost.toFixed(2)}`,
                      tokens: stats.totalTokens.toLocaleString(currentLocale()),
                    },
                  )
                : t('webDashboard.selection.costTokens', '{tokens} tokens this session', {
                    tokens: stats.totalTokens.toLocaleString(currentLocale()),
                  })
          }
          className="shrink-0 text-sm text-po-dim max-sm:hidden"
        >
          {sessionCost === null ? '' : `$${(sessionCost + agentCost).toFixed(2)}`}
        </span>
      </footer>
      <p role="status" className="px-5 text-sm text-po-green empty:hidden">
        {[...new Set(captions)].join(' · ')}
      </p>
    </>
  );
}
