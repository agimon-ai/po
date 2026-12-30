import { t, useT } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  Button,
  cn,
  Kbd,
  type PickerItem,
  PickerList,
  PickerContent,
  PinIcon,
  Spinner,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { resolveModes, type Mode, selectionAxes } from '../../lib/composition';
import { selectEffectiveSettings } from '../../lib/sessionLifecycleSelectors';
import type { AgentInfo, DialogRequest, ModelChoice } from '../../lib/sessionModel';
import { parseSelection } from '../../lib/statusLine';
import { switchPending, switchCue } from '../../lib/switchCue';
import { useRoom, currentRoom } from '../../stores/collaborationStore';
import { menuStore, setPendingMenu } from '../../stores/menuStore';
import { sessionsStore } from '../../stores/sessionsStore';
import {
  activateInWindow,
  answerDialogValue,
  cancelDialog,
  runCommand,
  invokeModeAction,
  sessionStoreFor,
  loadSettingOptions,
  pickSetting,
  pickMode as sendMode,
  selectFastMode,
  selectModel,
  selectThinkingLevel,
  useActiveSession,
} from '../../stores/sessionStore';
import { setDockOpen, setDockTab } from '../../stores/uiStore';
import { profileAccess } from './ProfileActions';

/*
 * What the selection bar's popups and the session settings panel both decide: the rows each axis
 * offers and what a pick sends. Kept out of the public views so only the two surfaces share it.
 */

function menuTitle(menu: string): string {
  switch (menu) {
    case 'preset':
      return t('webDashboard.selection.preset', 'Preset');
    case 'profile':
      return t('webDashboard.selection.profile', 'Profile');
    case 'domains':
      return t('webDashboard.selection.domains', 'Domains');
    case 'mode':
      return t('webDashboard.selection.modes', 'Modes');
    default:
      return menu;
  }
}

const DOMAIN_SELECTION_KIND = 'po-domains-selection';
const DOMAIN_SELECTION_VERSION = 1;

/** Team runs bill to their own sessions, so their spend arrives as a named status. */
const AGENT_COST_STATUS_KEY = 'po-team-cost';

/** The focused session's choices, what it has spent, and which axis dialog is claimed by which menu. */
export function useSessionSelection() {
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const raw = useActiveSession((state) => state.statuses['po-preset'] ?? '');
  const statuses = useActiveSession((state) => state.statuses);
  const widgets = useActiveSession((state) => state.widgets);
  const catalog = useActiveSession((state) => state.modes);
  const committedAgent = useActiveSession((state) => state.agent);
  const stats = useActiveSession((state) => state.stats);
  const liveCost = useActiveSession((state) => state.liveCost);
  const models = useActiveSession((state) => state.models);
  const change = useActiveSession((state) => state.settingsSwitch);
  const committedFast = useActiveSession((state) => state.fastMode);
  const levels = useActiveSession((state) => state.thinkingLevels);
  const dialog = useActiveSession((state) => state.dialog);
  const profileIdentity = useActiveSession((state) => state.profileIdentity);
  const pendingMenu = useStore(menuStore, (state) => state.pending);
  const claimed = useStore(menuStore, (state) => state.claimed);
  const client = useActiveSession((state) => state.settingClient);
  const offline =
    useStore(sessionsStore, (state) => activeId !== null && state.byId[activeId]?.attach === 'offline') ||
    client?.connected === false;
  const heldCount = useActiveSession(
    (state) =>
      state.lifecycle?.heldMessageCount ??
      state.entries.filter((entry) => entry.kind === 'queued' && entry.disposition !== 'handoff').length,
  );
  const streaming = useActiveSession((state) => state.streaming || state.lifecycle?.operation?.kind === 'run');
  const committed = parseSelection(raw);
  const catalogModes = resolveModes(statuses, widgets, catalog);
  const original = selectionAxes(statuses);
  const committedValues = (axis: string) =>
    axis === 'preset' ? [committed.preset] : (original.find((row) => row.name === axis)?.values ?? []);
  const effective = selectEffectiveSettings(
    sessionStoreFor(activeId).state,
    {},
    {
      fast: [String(committedFast)],
      ...(committedAgent ? { model: [modelLabelKey(committedAgent)], thinking: [committedAgent.thinkingLevel] } : {}),
      preset: [committed.preset],
      profile: committedValues('profile'),
      domains: committedValues('domains'),
      mode: catalogModes.filter((m) => m.availability === 'on').map((m) => m.id),
    },
  ).values;
  const modes: Mode[] = catalogModes.map((mode) =>
    mode.availability === 'unavailable'
      ? mode
      : { ...mode, availability: effective.mode?.includes(mode.id) ? 'on' : 'off' },
  );
  const selection = { ...committed, preset: effective.preset?.[0] ?? '' };
  const axes = original.map((axis) => {
    if (axis.name === 'domains') return { ...axis, values: effective.domains ?? axis.values };
    if (axis.name !== 'profile') return axis;
    return {
      ...axis,
      values: (effective.profile ?? []).map((id) =>
        profileIdentity?.name && id === profileIdentity.profile
          ? profileIdentity.name
          : (client?.options.profile?.items.find((item) => item.id === id)?.label ?? id),
      ),
    };
  });
  const model = effective.model?.[0];
  const split = model?.indexOf('/') ?? -1;
  const agent = committedAgent && {
    ...committedAgent,
    ...(model && split > 0 ? { provider: model.slice(0, split), model: model.slice(split + 1) } : {}),
    thinkingLevel: effective.thinking?.[0] ?? committedAgent.thinkingLevel,
  };
  const fastMode = effective.fast ? effective.fast[0] === 'true' : committedFast;
  const capabilities = agent && client?.capabilities?.model === modelLabelKey(agent) ? client.capabilities : undefined;
  const thinkingLevels = client?.enabled ? [...(capabilities?.levels ?? [])] : levels;
  const pending = change && switchPending(change) ? change : undefined;
  type Progress = 'waiting' | 'applying' | 'confirming' | 'back';
  const hint = (axis: string, collect?: (phase: Progress) => void) => {
    const progress = (phase: Progress, text: string) => {
      if (!collect) return [text];
      collect(phase);
      return [];
    };
    const keys = axis === 'model' ? ['model', 'thinking', 'fast'] : [axis];
    const notices = keys.flatMap((key) => {
      const local = client?.pending[key];
      if (client?.intents[key]?.state === 'confirming' || local === 'Confirming…')
        return progress('confirming', t('sessionSwitch.confirming', 'Confirming…'));
      const name = key.startsWith('mode:') ? 'mode' : key;
      if (
        change?.phase === 'failed' &&
        !local &&
        !change.resolution &&
        !change.held &&
        !change.retryable &&
        !change.compactionFailed &&
        (change.failedAxes ?? Object.keys(change.to)).some((id) => id === key || id === name)
      )
        return [switchCue(change, t, heldCount)];
      const error = client?.errors[key];
      if (error) return [error];
      if (local && local !== 'Applying…') return [local];
      const current = { ...pending?.to, ...pending?.queued?.to };
      const changing =
        pending &&
        (name === 'mode'
          ? [pending.to.mode, current.mode].some(
              (values) => values && values.includes(key.slice(5)) !== !!pending.from.mode?.includes(key.slice(5)),
            )
          : name in current);
      if (!local && !changing) return [];
      if (
        pending?.queued &&
        name in pending.queued.to &&
        JSON.stringify(pending.from[name as keyof typeof pending.from]) ===
          JSON.stringify(current[name as keyof typeof pending.from])
      )
        return progress('back', t('sessionSwitch.back', 'Switching back…'));
      return pending?.phase === 'waiting' || streaming
        ? progress('waiting', t('sessionSwitch.step', 'Applies after the current step'))
        : progress('applying', t('sessionSwitch.now', 'Applying…'));
    });
    if (axis === 'model' && agent && client?.enabled && !capabilities && !client.errors.thinking && !offline)
      notices.push(t('sessionSwitch.levels', 'Loading thinking levels…'));
    return [...new Set(notices)].join(' · ');
  };
  const builtin = (name: string) =>
    client?.enabled && (name === 'preset' || name === 'profile' || name === 'domains') ? name : undefined;
  const originValue = (name: string, multi = false) =>
    multi ? committedValues(name) : (committedValues(name)[0] ?? '');
  const reportedAgentCost = Number(statuses[AGENT_COST_STATUS_KEY] ?? '');
  return {
    activeId,
    selection,
    effective,
    change,
    offline,
    hint,
    builtin,
    originValue,
    axes,
    modes,
    agent,
    stats,
    models,
    fastMode,
    thinkingLevels,
    pendingMenu,
    profileIdentity: profileIdentity?.profile === effective.profile?.[0] ? profileIdentity : undefined,
    sessionCost: stats === null ? null : stats.cost + liveCost,
    // The durable server figure survives restarts; the live po-team-cost leads it while runs stream.
    agentCost: Math.max(stats?.agentCost ?? 0, Number.isFinite(reportedAgentCost) ? reportedAgentCost : 0),
    /** The dialog this axis asked for, when the claim named it and it is still open. */
    dialogFor: (name: string): DialogRequest | null =>
      !builtin(name) && dialog !== null && claimed !== null && claimed.dialogId === dialog.id && claimed.menu === name
        ? dialog
        : null,
  };
}

function modelLabelKey(agent: AgentInfo) {
  return agent.provider + '/' + agent.model;
}

export function SettingChoices({
  axis,
  onClose,
  onProfilePick,
}: {
  axis: 'preset' | 'domains' | 'profile';
  onClose?: () => void;
  onProfilePick?: () => void;
}) {
  const t = useT();
  const { activeId, offline, effective } = useSessionSelection();
  const room = useRoom(activeId);
  const cache = useActiveSession((state) => state.settingClient?.options[axis]);
  useEffect(() => {
    if (activeId && !offline) void loadSettingOptions(activeId, axis);
  }, [activeId, axis, offline]);
  const selected = effective[axis] ?? [];
  const unavailable = t('sessionSwitch.removed', 'No longer available');
  const items: PickerItem[] = (cache?.items ?? []).map((item) => ({
    value: item.id,
    title: item.label,
    subtitle: item.description,
    disabledReason: item.removed ? unavailable : undefined,
    props: axis === 'domains' ? { 'aria-checked': selected.includes(item.id), role: 'menuitemcheckbox' } : undefined,
  }));
  if (axis === 'profile' && cache && (cache.items.length || (!cache.loading && !cache.error)))
    items.unshift({ value: '', title: t('sessionSwitch.none', 'None') });
  const title = menuTitle(axis);
  const props = {
    items,
    value: axis === 'profile' && !selected.length ? [''] : selected,
    filterable: true,
    actions: axis === 'domains',
    loading:
      !cache || cache.loading ? (
        <>
          <Spinner />
          {t('sessionSwitch.loading', 'Loading choices…')}
        </>
      ) : undefined,
    footer: cache?.error ? (
      <p className="px-3 py-2 text-sm text-po-dim">
        {items.length
          ? t('sessionSwitch.refresh', 'Couldn’t refresh')
          : t('sessionSwitch.load', 'Couldn’t load choices')}{' '}
        <Button
          variant="ghost"
          disabled={offline || cache.loading}
          onClick={() => {
            if (activeId) void loadSettingOptions(activeId, axis);
          }}
        >
          {t('sessionSwitch.try', 'Try again')}
        </Button>
      </p>
    ) : undefined,
    onSelect: (id: string) => {
      if (!activeId || offline) return;
      if (axis === 'profile') {
        const choice = items.find((item) => item.value === id);
        if (
          !cache ||
          cache.loading ||
          cache.error ||
          !choice ||
          choice.disabledReason ||
          currentRoom(activeId) !== room ||
          !profileAccess(activeId, room).handoff
        )
          return;
        if (id !== (selected[0] ?? '')) pickSetting(activeId, axis, id ? [id] : []);
        onProfilePick?.();
        onClose?.();
        return;
      }
      const current =
        selectEffectiveSettings(sessionStoreFor(activeId).state, {}, { domains: selected }).values.domains ?? [];
      const next = axis === 'domains' ? toggleDomain(current, id) : id ? [id] : [];
      pickSetting(activeId, axis, next);
      onClose?.();
    },
  };
  return onClose ? <PickerContent align="start" title={title} {...props} /> : <PickerList label={title} {...props} />;
}

export function toggleDomain(selected: readonly string[], id: string) {
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
}

/** Only the built-in domains axis drafts a set; other plugin axes keep their single-reply contract. */
export function draftsDomains(name: string, command: string, multi: boolean): boolean {
  return name === 'domains' && command.replace(/^\//, '') === 'domains' && multi;
}
/** The rows a claimed axis dialog offers, and which of them are in effect now. */
export function axisChoices(
  menu: string,
  dialog: DialogRequest,
  values: readonly string[],
  multiple: boolean,
): { title: string; items: PickerItem[]; selected: string[] } {
  const title = menuTitle(menu);
  const items: PickerItem[] = dialog.options.map((option, index) => {
    const clean = menu === 'preset' || multiple ? option.replace(/^\[[ x]\]\s*/, '') : option;
    const separator = menu === 'preset' ? clean.indexOf(':') : -1;
    const description = dialog.descriptions?.[index] || undefined;
    const name = separator < 0 ? clean : clean.slice(0, separator);
    // Every profile but None gets a face: its avatar when the request sent one, otherwise initials.
    const face = menu === 'profile' && option !== 'None';
    return {
      value: multiple ? clean : option,
      title: name,
      subtitle: separator < 0 ? description : clean.slice(separator + 1).trim(),
      ...(face ? { lead: <AgentAvatar name={name} image={dialog.icons?.[index] || undefined} size="sm" /> } : {}),
      props: { 'data-testid': `dialog-option-${index}` },
    };
  });
  const marked = items.filter((_, index) => dialog.options[index].startsWith('[x]')).map((item) => item.value);
  const selected = dialog.options.some((option) => /^\[[ x]\]/.test(option))
    ? marked
    : items.filter((item) => values.includes(item.title)).map((item) => item.value);
  return { title, items, selected };
}

/** Replies to a claimed axis dialog: one pick, a drafted domain set, or a cancel. */
export function axisReplies(dialog: DialogRequest) {
  return {
    onSelect: (option: string): void => answerDialogValue(dialog.id, option),
    onApply: (domains: string[]): void =>
      answerDialogValue(
        dialog.id,
        JSON.stringify({ kind: DOMAIN_SELECTION_KIND, version: DOMAIN_SELECTION_VERSION, domains }),
      ),
    onCancel: (): void => cancelDialog(dialog.id),
  };
}

/** Asking an axis goes through its slash command; the dialog it opens is claimed as this menu. */
export function askAxis(name: string, command: string): void {
  setPendingMenu(name);
  runCommand(command);
}

/** Modes are commands and workspace navigation, not drafted selections. */
export function modeChoices(modes: readonly Mode[]): { items: PickerItem[]; active: string[] } {
  const items: PickerItem[] = modes.map((mode) => ({
    value: mode.id,
    title: mode.name,
    disabledReason:
      mode.availability === 'unavailable'
        ? mode.unavailableReason || t('webDashboard.selection.modeUnavailable', 'Unavailable in this session')
        : undefined,
    lead: <Kbd className="w-8 justify-center">{mode.keys}</Kbd>,
    trail:
      mode.availability === 'unavailable' ? (
        <span data-testid={`mode-reason-${mode.name}`} className="sr-only">
          {mode.unavailableReason}
        </span>
      ) : mode.detail ? (
        <span data-testid={`mode-detail-${mode.name}`} className="truncate">
          {mode.detail}
        </span>
      ) : undefined,
    props: { 'data-testid': `mode-${mode.name}`, 'data-availability': mode.availability },
  }));
  return { items, active: modes.filter((mode) => mode.availability === 'on').map((mode) => mode.id) };
}

/** Toggles a mode, or opens Activity for one that lives there. False when the id is unknown. */
export function pickMode(modes: readonly Mode[], id: string): boolean {
  const mode = modes.find((item) => item.id === id);
  if (mode === undefined) return false;
  if (mode.activityGroup !== undefined) {
    setDockOpen(true);
    setDockTab(sessionsStore.state.activeId, 'activity');
  } else void flipMode(mode);
  return true;
}

/**
 * An input-free flip goes straight to the modes API. A mode that must ask something first keeps
 * the `/mode` command, whose dialog the settings panel claims as this menu.
 */
export async function flipMode(mode: Mode): Promise<void> {
  const id = sessionsStore.state.activeId;
  if (id && mode.availability === 'off' && (await activateInWindow(mode.id, id))) return;
  if (id && sessionStoreFor(id).state.settingClient?.enabled) {
    if (mode.toggle === undefined) setPendingMenu('mode');
    sendMode(id, mode.id, mode.availability !== 'on', mode.toggle === undefined);
    return;
  }
  if (mode.toggle !== undefined) return invokeModeAction(mode.id, mode.toggle);
  setPendingMenu('mode');
  runCommand(`/mode ${mode.id}`);
}

/** The model as a person reads it: a shared model by its name, any other as provider/id. */
export function modelLabel(agent: AgentInfo | null, models: readonly ModelChoice[]): string {
  if (agent === null) return '';
  if (!agent.provider.startsWith('shared-')) return `${agent.provider}/${agent.model}`;
  return models.find((model) => model.provider === agent.provider && model.id === agent.model)?.name ?? agent.model;
}

export function useModelList(agent: AgentInfo | null, models: readonly ModelChoice[], pinned: readonly string[]) {
  const tiers = useActiveSession((state) => state.tierModels);
  const [expanded, setExpanded] = useState(false);
  const [searching, setSearching] = useState(false);
  const preferred = new Set([...pinned, ...(tiers ?? [])]);
  const all = modelChoices(agent, models, pinned);
  const items = all.filter((item) => preferred.has(item.value));
  const others = all.filter((item) => !preferred.has(item.value));
  if (!searching && others.length) {
    items.push({
      value: 'toggle-other-models',
      title: expanded
        ? t('webDashboard.selection.hideOthers', 'Hide other models')
        : t('webDashboard.selection.otherModels', 'Other models ({count})', { count: others.length }),
    });
  }
  if (expanded || searching) items.push(...others);
  return {
    items,
    onInput: (event: React.FormEvent<HTMLInputElement>) => setSearching(Boolean(event.currentTarget.value.trim())),
    toggle(value: string) {
      if (value !== 'toggle-other-models') return false;
      setExpanded((open) => !open);
      return true;
    },
  };
}

/** Pinned models first, in the offered order; a pin whose provider is not connected is not offered, so it never shows. */
export function modelChoices(
  agent: AgentInfo | null,
  models: readonly ModelChoice[],
  pinned: readonly string[] = [],
): PickerItem[] {
  const pins = new Set(pinned);
  const isPinned = (model: ModelChoice) => pins.has(`${model.provider}/${model.id}`);
  return [...models.filter(isPinned), ...models.filter((model) => !isPinned(model))].map((model) => ({
    value: `${model.provider}/${model.id}`,
    title: model.provider.startsWith('shared-') ? model.name : model.id,
    subtitle: !model.provider.startsWith('shared-') && model.name !== model.id ? model.name : undefined,
    lead: model.provider.startsWith('shared-') ? undefined : (
      <span className="w-24 truncate text-sm text-po-dim">{model.provider}</span>
    ),
    trail:
      isPinned(model) || model.reasoning ? (
        <span className="inline-flex items-center gap-1.5">
          {model.reasoning ? t('webDashboard.selection.modelThinks', 'thinks') : null}
          {isPinned(model) ? (
            <PinIcon
              role="img"
              aria-label={t('webDashboard.selection.modelPinned', 'Pinned')}
              className="size-3.5 text-po-dim"
            />
          ) : null}
        </span>
      ) : undefined,
    props: {
      'data-testid': `model-${model.provider}-${model.id}`,
      'data-current': agent?.model === model.id && agent.provider === model.provider,
      'data-pinned': isPinned(model) || undefined,
    },
  }));
}

/** Switches to the picked model. False when the value names no offered model. */
export function pickModel(models: readonly ModelChoice[], value: string): boolean {
  const model = models.find((item) => `${item.provider}/${item.id}` === value);
  if (model === undefined) return false;
  selectModel(model.provider, model.id);
  return true;
}

function ModelLoading() {
  const t = useT();
  return (
    <>
      <Spinner label={t('webDashboard.selection.modelsLoadingLabel', 'asking the session for its models')} />
      {t('webDashboard.selection.modelsLoading', 'asking the session for its models…')}
    </>
  );
}

export const MODEL_LOADING = <ModelLoading />;

/** Thinking level and Codex Fast, under the model list. `onThinking` runs after a level is picked. */
export function ModelExtras({
  agent,
  levels,
  fastMode,
  onThinking,
}: {
  agent: AgentInfo | null;
  levels: readonly string[];
  fastMode: boolean;
  onThinking?: () => void;
}) {
  const t = useT();
  const client = useActiveSession((state) => state.settingClient);
  const known = agent && client?.capabilities?.model === modelLabelKey(agent) ? client.capabilities : undefined;
  const capabilityError = client?.enabled && !known ? client.errors.thinking : undefined;
  const codex = client?.enabled ? known?.fast === true : agent?.provider === 'openai-codex';
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 px-3 py-2">
        <span className="mr-1 text-sm font-semibold text-po-dim">
          {t('webDashboard.selection.thinking', 'Thinking')}
        </span>
        {levels.length === 0 ? (
          <span className="text-sm text-po-dim">
            {capabilityError ??
              (client?.enabled && known
                ? t('sessionSwitch.noLevels', 'No thinking levels available')
                : t('sessionSwitch.levels', 'Loading thinking levels…'))}
          </span>
        ) : null}
        {levels.map((level) => {
          const current = agent?.thinkingLevel === level;
          return (
            <Button
              key={level}
              variant="ghost"
              size="xs"
              data-testid={`thinking-${level}`}
              aria-pressed={current}
              data-current={current}
              onClick={() => {
                selectThinkingLevel(level);
                onThinking?.();
              }}
              className={cn('min-h-11', current && 'bg-po-tint-green font-semibold text-po-green')}
            >
              {level}
            </Button>
          );
        })}
      </div>
      <div className="flex items-center gap-2 border-t border-po-border-soft px-3 py-2">
        <Button
          variant="ghost"
          size="xs"
          role="switch"
          aria-label={t('webDashboard.selection.codexFast', 'Codex Fast')}
          aria-checked={codex && fastMode}
          aria-describedby="codex-fast-description"
          data-testid="fast-toggle"
          disabled={!codex}
          onClick={() => {
            selectFastMode(!fastMode);
            onThinking?.();
          }}
          className={cn('min-h-11', codex && fastMode && 'bg-po-tint-green text-po-green')}
        >
          {codex && fastMode
            ? t('webDashboard.selection.fastOn', 'Fast on')
            : t('webDashboard.selection.fastOff', 'Fast off')}
        </Button>
        <span id="codex-fast-description" className="text-sm text-po-dim">
          {client?.enabled && !known
            ? (capabilityError ?? t('sessionSwitch.loadingFast', 'Checking Fast availability…'))
            : codex
              ? t('webDashboard.selection.fastCost', 'Priority processing may cost more.')
              : t('webDashboard.selection.fastCodexOnly', 'Fast is available only for Codex.')}
        </span>
      </div>
    </>
  );
}
