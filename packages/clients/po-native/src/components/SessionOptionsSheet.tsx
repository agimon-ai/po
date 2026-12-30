import { t, type OpenSettingsOptions } from '@agimon-ai/po-core/native';
import { nativeApiTransport } from '@agimon-ai/po-core/web';
import { Button, Input, Sheet, Spinner, selectionTick } from '@agimon-ai/po-native-components';
import { SwitchNotice } from '@agimon-ai/po-native-dashboard';
import {
  clearPendingMenu,
  dismissSettingsSwitch,
  retrySettingsSwitch,
  loadSettingOptions,
  pickMode,
  pickSetting,
  selectEffectiveSettings,
  selectFastMode,
  answerDialogValue,
  cancelDialog,
  type DialogRequest,
  loadModelChoices,
  menuStore,
  resolveModes,
  parseSelection,
  runCommand,
  selectionAxes,
  selectModel,
  selectThinkingLevel,
  sessionStoreFor,
  sessionsStore,
  switchPending,
  switchTarget,
  useAssistantWake,
  setPendingMenu,
  toggleMode,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Pressable, Text, View } from 'react-native';

import { loadSessionProfiles, profileChoices, selectSessionProfile } from '../services/sessionProfiles';
import type { ProfileCatalog } from '../services/sessionProfiles/type';
import { whenConnected } from '../services/sessionRuntime';
import {
  type SessionChoice,
  SessionChoicesView,
  SessionOverview,
  SessionOptionRow,
  sessionChoicesStyles as styles,
} from './SessionChoicesView';
import { WakePeriodView } from './WakePeriodView';

export { type SessionChoice, SessionChoicesView, SessionOptionRow } from './SessionChoicesView';

/** A domains reply the session accepts as one set, the same payload the cockpit sends. */
const DOMAIN_SELECTION = { kind: 'po-domains-selection', version: 1 } as const;

/** The menu a mode's question is claimed under, so a mode that asks (Plan's flavor) answers in this sheet. */
const MODE_AXIS = 'mode';

type Page = 'menu' | 'wake' | 'model' | 'thinking' | 'profile' | { axis: string; command: string; multi: boolean };

export interface SessionOptionsSheetProps {
  sessionId: string;
  handoff: 'owner' | 'cloud' | 'unavailable';
  sessionActions?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens the workspace defaults these values start from; the link is left out when absent. */
  onOpenWorkspaceDefaults?: () => void;
  /** Opens Settings > Providers on this session's owning host. */
  onOpenProviders?: (options?: OpenSettingsOptions) => void;
  /** Jumps to this session's place in the organization chart or profile organization tab. Kept for older callers. */
  organizationLink?: SessionOptionsLink;
  /** Opens the organization chart on this assistant with its decision controls. */
  orgChartLink?: SessionOptionsLink;
  /** Opens this assistant's profile on its Organization tab. */
  profileOrganizationLink?: SessionOptionsLink;
  /** This assistant's role in its workspace, such as "Coordinator of Docs", with a one-line boundary summary. */
  assistantRoleSummary?: { title: string; detail?: string };
}

/** A menu row that closes the sheet and navigates. */
export interface SessionOptionsLink {
  label: string;
  value?: string;
  onPress: () => void;
}

/**
 * The cockpit's selection bar as one sheet: each row shows its value, and choosing a row shows its
 * options in place. Negotiated built-ins use session-owned intents; plugins and old peers retain their dialogs.
 */
export function SessionOptionsSheet(props: SessionOptionsSheetProps) {
  return props.open ? <OpenSessionOptionsSheet key={props.sessionId} {...props} /> : null;
}

function OpenSessionOptionsSheet({
  sessionId,
  open,
  onOpenChange,
  onOpenWorkspaceDefaults,
  onOpenProviders,
  handoff,
  sessionActions,
  organizationLink,
  orgChartLink,
  profileOrganizationLink,
  assistantRoleSummary,
}: SessionOptionsSheetProps) {
  const store = sessionStoreFor(sessionId);
  const change = useStore(store, (state) => state.settingsSwitch);
  const client = useStore(store, (state) => state.settingClient);
  const enabled = client?.enabled === true;
  const meta = useStore(sessionsStore, (state) => state.byId[sessionId]);
  const offline = client?.connected === false || meta?.attach === 'offline';
  const readOnly = offline || meta?.canInteract === false;
  const blocked = readOnly || (!enabled && switchPending(change));
  const heldCount = useStore(store, (state) => state.lifecycle?.heldMessageCount);
  const fastMode = useStore(store, (state) => state.fastMode);
  const statuses = useStore(store, (state) => state.statuses);
  const widgets = useStore(store, (state) => state.widgets);
  const catalog = useStore(store, (state) => state.modes);
  const currentAgent = useStore(store, (state) => state.agent);
  const models = useStore(store, (state) => state.models);
  const pinned = useStore(store, (state) => state.pinnedModels);
  const legacyLevels = useStore(store, (state) => state.thinkingLevels);
  const dialog = useStore(store, (state) => state.dialog);
  const streaming = useStore(store, (state) => state.streaming);
  const contextPercent = useStore(store, (state) => state.stats?.contextPercent ?? null);
  // The same sum the cockpit's meter shows: settled cost, the run in flight, and subagent spend.
  const cost = useStore(store, (state) =>
    state.stats === null
      ? null
      : state.stats.cost +
        state.liveCost +
        Math.max(state.stats.agentCost ?? 0, Number(state.statuses['po-team-cost'] ?? '') || 0),
  );
  const claimed = useStore(menuStore, (state) => state.claimed);
  const [page, setPage] = useState<Page>('menu');
  const [query, setQuery] = useState('');
  const [expandedModels, setExpandedModels] = useState(false);
  const tierModels = useStore(store, (state) => state.tierModels);
  const wake = useAssistantWake(nativeApiTransport, sessionId, statuses['po-profile']);
  // Pinned models first, as in the cockpit picker; a pin whose provider is not connected is never offered.
  const matchingModels = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = models.filter((model) =>
      `${model.id} ${model.provider} ${model.name}`.toLowerCase().includes(needle),
    );
    const pins = new Set(pinned);
    const isPinned = (model: (typeof models)[number]) => pins.has(`${model.provider}/${model.id}`);
    return [...matches.filter(isPinned), ...matches.filter((model) => !isPinned(model))].map((model) => ({
      model,
      pinned: isPinned(model),
    }));
  }, [models, pinned, query]);
  const [drafted, setDrafted] = useState<string[] | undefined>(undefined);
  // The mode whose switch asked a question, and the last question this sheet opened, so Back does not reopen it.
  const [askedMode, setAskedMode] = useState<string | null>(null);
  const [shownQuestion, setShownQuestion] = useState<string | null>(null);

  const selection = parseSelection(statuses['po-preset'] ?? '');
  const axes = selectionAxes(statuses);
  const committedModes = resolveModes(statuses, widgets, catalog);
  const axisPage = typeof page === 'object' ? page : undefined;
  const canSwitch = handoff === 'owner';
  const direct =
    enabled && (page !== 'profile' || canSwitch)
      ? page === 'profile'
        ? 'profile'
        : axisPage?.axis === 'preset' || axisPage?.axis === 'domains'
          ? axisPage.axis
          : undefined
      : undefined;
  const readValues = () =>
    selectEffectiveSettings(
      store.state,
      {},
      {
        preset: selection.preset ? [selection.preset] : [],
        profile: axes.find((axis) => axis.name === 'profile')?.values ?? [],
        domains: axes.find((axis) => axis.name === 'domains')?.values ?? [],
        mode: committedModes.filter((mode) => mode.availability === 'on').map((mode) => mode.id),
        model: currentAgent ? [currentAgent.provider + '/' + currentAgent.model] : [],
        thinking: [currentAgent?.thinkingLevel ?? 'off'],
        fast: [String(fastMode)],
      },
    ).values;
  const values = enabled ? readValues() : undefined;
  const modes = committedModes.map((mode) => ({
    ...mode,
    on: values?.mode?.includes(mode.id) ?? mode.availability === 'on',
  }));
  const modelKey = values?.model?.[0];
  const slash = modelKey?.indexOf('/') ?? -1;
  const agent =
    modelKey && slash > 0
      ? { provider: modelKey.slice(0, slash), model: modelKey.slice(slash + 1), thinkingLevel: values?.thinking?.[0] }
      : currentAgent;
  const capabilities = client?.capabilities?.model === modelKey ? client?.capabilities : undefined;
  const levels = enabled ? (capabilities?.levels ?? []) : legacyLevels;
  const checking = t('native.sessionOptions.checking', 'Checking model support…');
  const fast = values?.fast?.[0] === 'true';
  const fastLabel = fast ? t('native.sessionOptions.on', 'On') : t('native.sessionOptions.off', 'Off');
  const thinking = values?.thinking?.[0] ?? agent?.thinkingLevel ?? 'off';
  const unsupported = t('native.sessionOptions.thinkingUnsupported', 'Not supported by this model');
  const fastRow = enabled ? (
    <SessionOptionRow
      label={t('native.sessionOptions.fast', 'Fast')}
      value={
        offline
          ? fastLabel
          : !capabilities
            ? checking
            : !capabilities.fast
              ? t('native.sessionOptions.codexOnly', 'Works only with Codex models')
              : fastLabel
      }
      onPress={
        !readOnly && capabilities?.fast
          ? () =>
              whenConnected(sessionId, () => {
                selectionTick();
                selectFastMode(readValues().fast?.[0] !== 'true', sessionId);
              })
          : undefined
      }
    />
  ) : null;
  const claimedDialog: DialogRequest | null =
    !direct &&
    axisPage !== undefined &&
    dialog !== null &&
    claimed?.dialogId === dialog.id &&
    claimed.menu === axisPage.axis
      ? dialog
      : null;
  // A mode switch's question arrives while the menu shows: open it in place, as an axis row's options open.
  if (
    page === 'menu' &&
    dialog !== null &&
    dialog.id !== shownQuestion &&
    claimed?.dialogId === dialog.id &&
    claimed.menu === MODE_AXIS
  ) {
    setShownQuestion(dialog.id);
    setPage({ axis: MODE_AXIS, command: MODE_AXIS, multi: false });
  }

  useEffect(() => {
    if (!enabled && blocked && !readOnly && page !== 'wake') setPage('menu');
    else if (!readOnly && (page === 'model' || (!enabled && page === 'thinking')))
      whenConnected(sessionId, () => loadModelChoices(sessionId, nativeApiTransport));
  }, [blocked, enabled, readOnly, page, sessionId]);
  useEffect(() => {
    if (direct && !offline) void loadSettingOptions(sessionId, direct, nativeApiTransport);
  }, [direct, offline, sessionId]);
  // Closed before its question arrived: the composer answers it instead of a sheet that is gone.
  useEffect(() => () => clearPendingMenu(), []);

  const back = () => {
    if (claimedDialog !== null) whenConnected(sessionId, () => cancelDialog(claimedDialog.id, sessionId));
    setDrafted(undefined);
    setPage('menu');
    setQuery('');
    setExpandedModels(false);
  };
  const close = (next: boolean) => {
    if (!next) back();
    onOpenChange(next);
  };
  const askDialog = useCallback(
    (axis: string, command: string, multi: boolean) => {
      setPendingMenu(axis);
      whenConnected(sessionId, () => runCommand(command.startsWith('/') ? command : `/${command}`, sessionId));
      setPage({ axis, command, multi });
    },
    [sessionId],
  );
  const recoverProfile = useCallback(() => askDialog('profile', 'profile', false), [askDialog]);
  const profile = useProfileChoices({
    active: !enabled && page === 'profile' && canSwitch,
    sessionId,
    current: statuses['po-profile'],
    streaming,
    onBack: back,
    onApplied: () => onOpenChange(false),
    onRecover: recoverProfile,
  });
  const ask = (axis: string, command: string, multi: boolean) => {
    if (axis === 'profile') setPage('profile');
    else if (enabled && (axis === 'domains' || axis === 'preset')) setPage({ axis, command, multi });
    else askDialog(axis, command, multi);
  };

  const title =
    page === 'menu'
      ? t('native.sessionOptions.title', 'Session options')
      : page === 'model'
        ? t('native.sessionOptions.model', 'Model')
        : page === 'thinking'
          ? t('native.sessionOptions.thinking', 'Thinking')
          : axisPage?.axis === 'preset'
            ? t('native.sessionOptions.preset', 'Preset')
            : axisPage?.axis === MODE_AXIS
              ? (
                  modes.find((mode) => mode.id === askedMode)?.name ?? t('native.sessionOptions.modes', 'Modes')
                ).replace(/^./u, (letter) => letter.toUpperCase())
              : (axisPage?.axis ?? '').replace(/^./u, (letter) => letter.toUpperCase());

  const reason =
    handoff === 'cloud'
      ? meta?.summary?.profile
        ? t('native.handoff.bound', 'Cloud profile fixed at creation')
        : t('native.handoff.shared', 'Cloud room shared with organization')
      : t('native.handoff.owner', 'Only the owner of an unpinned session can switch.');
  const disclosure = (
    <Text style={styles.meta}>
      {t(
        'native.handoff.summary',
        'Change assistant permanently. Earlier messages will be summarized for the new assistant. Only the owner of an unpinned session can switch.',
      )}
    </Text>
  );
  let body: ReactElement | undefined;
  let choices: SessionChoice[] = [];
  let onPick: ((key: string) => void) | undefined;
  let footer: ReactElement | undefined;
  let empty: ReactElement | undefined;
  if (page === 'menu') {
    const modeRows = modes.map((mode) => ({
      key: mode.id,
      label: mode.name.replace(/^./u, (letter) => letter.toUpperCase()),
      on: mode.on,
      disabled: blocked || mode.availability === 'unavailable',
      hint:
        mode.availability === 'unavailable'
          ? mode.unavailableReason || t('native.sessionOptions.modeUnavailable', 'Unavailable in this session')
          : (client?.errors['mode:' + mode.id] ?? client?.pending['mode:' + mode.id] ?? mode.detail),
    }));
    const toggle = (id: string) =>
      whenConnected(sessionId, () => {
        if (blocked) return;
        const mode = modes.find((item) => item.id === id);
        if (!mode || mode.availability === 'unavailable') return;
        // A mode without a plain toggle asks on the way; claim that question for this sheet.
        if (!mode.toggle) {
          setPendingMenu(MODE_AXIS);
          setAskedMode(id);
        }
        if (!enabled) return void toggleMode(id, sessionId, nativeApiTransport);
        pickMode(sessionId, id, !readValues().mode?.includes(id), !mode.toggle, nativeApiTransport);
      });
    body = (
      <View style={styles.list}>
        <SessionOverview contextPercent={contextPercent} cost={cost} modes={modeRows} onToggle={toggle} />
        <SessionOptionRow
          first
          label={t('native.sessionOptions.preset', 'Preset')}
          value={(values?.preset ? values.preset[0] : selection.preset) || t('native.sessionOptions.none', 'None')}
          onPress={blocked ? undefined : () => ask('preset', 'preset', false)}
        />
        {axes.map((axis) => (
          <SessionOptionRow
            key={axis.name}
            label={axis.name.replace(/^./u, (letter) => letter.toUpperCase())}
            value={
              (
                (axis.name === 'domains' || axis.name === 'profile' ? values?.[axis.name] : undefined) ?? axis.values
              ).join(', ') || axis.emptyLabel
            }
            onPress={
              blocked || (axis.name === 'profile' && !canSwitch)
                ? undefined
                : () => ask(axis.name, axis.command, axis.multi)
            }
          />
        ))}
        {!canSwitch ? (
          <Text style={styles.meta}>
            {t('native.handoff.unavailable', 'Change assistant unavailable. {reason}', { reason })}
          </Text>
        ) : null}
        {sessionActions}
        {wake.settings ? (
          <SessionOptionRow
            label={t('native.sessionOptions.wake', 'Wake period')}
            value={wake.settings ? wake.summary : wake.error || t('native.sessionOptions.loading', 'Loading…')}
            onPress={wake.settings && !readOnly ? () => setPage('wake') : undefined}
          />
        ) : null}
        <SessionOptionRow
          label={t('native.sessionOptions.model', 'Model')}
          value={
            agent?.provider.startsWith('shared-')
              ? (models.find((model) => model.provider === agent.provider && model.id === agent.model)?.name ??
                agent.model)
              : (agent?.model ?? t('native.sessionOptions.defaultModel', 'Default'))
          }
          mono={!agent?.provider.startsWith('shared-')}
          onPress={blocked ? undefined : () => setPage('model')}
        />
        <SessionOptionRow
          label={t('native.sessionOptions.thinking', 'Thinking')}
          value={!enabled || offline || levels.length ? thinking : capabilities ? unsupported : checking}
          onPress={blocked || (enabled && !levels.length) ? undefined : () => setPage('thinking')}
        />
        {fastRow}
        {!enabled && blocked && change ? (
          <Text style={styles.meta}>
            {t('sessionSwitch.pending', 'Pending: {target}', { target: switchTarget(change, t) })}
          </Text>
        ) : null}
        {onOpenWorkspaceDefaults ? (
          <SessionOptionRow
            label={t('native.sessionOptions.workspaceDefaults', 'Workspace defaults')}
            value=""
            onPress={() => {
              close(false);
              onOpenWorkspaceDefaults();
            }}
          />
        ) : null}
        {assistantRoleSummary ? (
          <SessionOptionRow label={assistantRoleSummary.title} value={assistantRoleSummary.detail ?? ''} />
        ) : null}
        {[orgChartLink, profileOrganizationLink, organizationLink].map((link) =>
          link ? (
            <SessionOptionRow
              key={link.label}
              label={link.label}
              value={link.value ?? ''}
              onPress={() => {
                close(false);
                link.onPress();
              }}
            />
          ) : null,
        )}
      </View>
    );
  } else if (!canSwitch && (page === 'profile' || axisPage?.axis === 'profile')) {
    body = <Text style={styles.meta}>{reason}</Text>;
  } else if (page === 'model') {
    body = (
      <>
        <Input
          value={query}
          onChangeText={setQuery}
          placeholder={t('native.sessionOptions.searchModels', 'Search models')}
          accessibilityLabel={t('native.sessionOptions.searchModels', 'Search models')}
          autoCapitalize="none"
        />
        {fastRow}
      </>
    );
    choices = matchingModels.map(({ model, pinned: isPinned }) => {
      const provider = model.provider.startsWith('shared-') ? undefined : model.provider;
      const pin = isPinned ? t('native.sessionOptions.pinned', 'pinned') : undefined;
      return {
        key: `${model.provider}/${model.id}`,
        label: model.provider.startsWith('shared-') ? model.name : model.id,
        hint: [provider, pin].filter(Boolean).join(' · ') || undefined,
        on: agent?.provider === model.provider && agent.model === model.id,
        mono: true,
      };
    });
    if (!query.trim()) {
      const preferred = new Set([...pinned, ...(tierModels ?? [])]);
      const other = choices.filter((choice) => !preferred.has(choice.key));
      if (other.length) {
        choices = choices.filter((choice) => preferred.has(choice.key));
        choices.push({
          key: 'toggle-other-models',
          label: expandedModels
            ? t('webDashboard.selection.hideOthers', 'Hide other models')
            : t('webDashboard.selection.otherModels', 'Other models ({count})', { count: other.length }),
          on: false,
        });
        if (expandedModels) choices.push(...other);
      }
    }
    empty =
      models.length === 0 ? (
        <View style={styles.waiting}>
          <Spinner
            size="small"
            color="dim"
            label={t('native.sessionOptions.askingModels', 'Asking the session for its models')}
          />
        </View>
      ) : (
        <Text style={styles.meta}>
          {t('native.sessionOptions.noModels', 'No models match. Try a model or provider name.')}
        </Text>
      );
    onPick = (key) => {
      if (key === 'toggle-other-models') {
        setExpandedModels((open) => !open);
        return;
      }
      const model = models.find((item) => `${item.provider}/${item.id}` === key);
      if (enabled) {
        if (model) whenConnected(sessionId, () => selectModel(model.provider, model.id, sessionId));
        return;
      }
      if (model && whenConnected(sessionId, () => selectModel(model.provider, model.id, sessionId)))
        onOpenChange(false);
      else back();
    };
    if (onOpenProviders) {
      footer = (
        <Button
          variant="outline"
          size="card"
          testID="manage-chat-model-providers"
          onPress={() => {
            close(false);
            onOpenProviders({ anchor: 'chat-models' });
          }}
        >
          {t('native.sessionOptions.manageChatModelProviders', 'Manage chat model providers')}
        </Button>
      );
    }
  } else if (page === 'thinking') {
    if (enabled && !levels.length)
      empty = <Text style={styles.meta}>{offline ? thinking : capabilities ? unsupported : checking}</Text>;
    choices = levels.map((level) => ({ key: level, label: level, on: thinking === level }));
    onPick = (level) => {
      if (enabled) {
        if (levels.includes(level)) whenConnected(sessionId, () => selectThinkingLevel(level, sessionId));
        return;
      }
      if (whenConnected(sessionId, () => selectThinkingLevel(level, sessionId))) onOpenChange(false);
      else setPage('menu');
    };
  } else if (page === 'wake') {
    return (
      <Sheet open={open} onOpenChange={close}>
        {assistantRoleSummary ? (
          <Text style={styles.meta}>
            {assistantRoleSummary.detail
              ? `${assistantRoleSummary.title} · ${assistantRoleSummary.detail}`
              : assistantRoleSummary.title}
          </Text>
        ) : null}
        {wake.settings && !readOnly ? (
          <WakePeriodView
            summary={wake.summary}
            help={
              wake.inheritedLabel && wake.inheritedSource === 'Profile'
                ? t('native.sessionOptions.wakeHelpProfile', '15 minutes to 7 days. Your profile uses {period}.', {
                    period: wake.inheritedLabel,
                  })
                : t('native.sessionOptions.wakeHelp', '15 minutes to 7 days.')
            }
            minutes={wake.minutes}
            override={wake.settings.overrideMs !== undefined}
            busy={wake.busy}
            error={wake.error}
            save={wake.save}
            onBack={back}
          />
        ) : (
          <SessionChoicesView
            offline={offline}
            title={t('native.sessionOptions.wake', 'Wake period')}
            onBack={back}
            header={
              <Text style={styles.meta}>
                {wake.summary || wake.error || t('native.sessionOptions.wakeLoading', 'Loading wake period…')}
              </Text>
            }
          />
        )}
      </Sheet>
    );
  } else if (direct) {
    const list = client?.options[direct];
    const selected = values?.[direct] ?? [];
    choices = (list?.items ?? []).map((item) => ({
      key: item.id,
      label: item.label,
      on: selected.includes(item.id),
      disabled: item.removed,
      hint: item.removed ? t('native.sessionOptions.removed', 'No longer available') : item.description,
    }));
    if (direct === 'profile' && list && ((!list.loading && !list.error) || choices.length))
      choices.unshift({ key: '', label: t('native.sessionOptions.none', 'None'), on: !selected.length });
    if ((!list || list.loading) && !offline)
      body = <Spinner size="small" color="dim" label={t('native.sessionOptions.loading', 'Loading…')} />;
    else if (list?.error)
      footer = (
        <View>
          <Text style={styles.meta} accessibilityRole="alert">
            {choices.length
              ? t('native.sessionOptions.refreshFailed', "Couldn't refresh")
              : t('native.sessionOptions.loadFailed', 'Couldn’t load choices.')}
          </Text>
          <Button
            variant="outline"
            disabled={offline}
            onPress={() => loadSettingOptions(sessionId, direct, nativeApiTransport)}
          >
            {t('native.common.retry', 'Retry')}
          </Button>
        </View>
      );
    else if (!choices.length && !offline)
      empty = (
        <Text style={styles.meta}>
          {t('native.sessionOptions.noChoices', 'No options available for this session.')}
        </Text>
      );
    onPick = (key) =>
      whenConnected(sessionId, () => {
        const current = readValues()[direct] ?? [];
        const next =
          direct === 'domains'
            ? current.includes(key)
              ? current.filter((item) => item !== key)
              : [...current, key]
            : key
              ? [key]
              : [];
        pickSetting(sessionId, direct, next, nativeApiTransport);
      });
  } else if (claimedDialog === null) {
    body = (
      <View style={styles.waiting}>
        <Spinner size="small" color="dim" label={t('native.sessionOptions.asking', 'Asking the session')} />
      </View>
    );
  } else {
    const askedHere = axisPage?.axis === MODE_AXIS;
    // A mode's question reads as its title, such as "Activate: Flavor", above the choices.
    if (askedHere && claimedDialog.title) body = <Text style={styles.meta}>{claimedDialog.title}</Text>;
    const options = claimedDialog.options.map((option) => {
      const marked = option.startsWith('[x]');
      const clean = option.replace(/^\[[ x]\]\s*/u, '');
      const colon = axisPage?.axis === 'preset' || askedHere ? clean.indexOf(':') : -1;
      return {
        raw: option,
        value: axisPage?.multi ? clean : option,
        label: colon < 0 ? clean : clean.slice(0, colon),
        hint: colon < 0 ? undefined : clean.slice(colon + 1).trim(),
        marked,
      };
    });
    const multi = axisPage?.multi === true && axisPage.axis === 'domains';
    const current = drafted ?? options.filter((option) => option.marked).map((option) => option.value);
    choices = options.map((option) => ({
      key: option.value,
      label: option.label,
      ...(option.hint ? { hint: option.hint } : {}),
      on: multi ? current.includes(option.value) : selectionValues(axisPage, selection, axes).includes(option.label),
    }));
    onPick = (value) => {
      if (!multi) {
        // A mode can ask again (an action, then its flavor); claim the follow-up for this sheet too.
        if (askedHere) setPendingMenu(MODE_AXIS);
        const sent = whenConnected(sessionId, () => answerDialogValue(claimedDialog.id, value, sessionId));
        // A mode's answer returns to the menu so its switch shows the change; other rows are done.
        if (sent && !askedHere) onOpenChange(false);
        else setPage('menu');
        return;
      }
      setDrafted(current.includes(value) ? current.filter((item) => item !== value) : [...current, value]);
    };
    if (multi)
      footer = (
        <Pressable
          accessibilityRole="button"
          disabled={readOnly}
          onPress={() => {
            const sent = whenConnected(sessionId, () =>
              answerDialogValue(claimedDialog.id, JSON.stringify({ ...DOMAIN_SELECTION, domains: current }), sessionId),
            );
            setDrafted(undefined);
            if (sent) onOpenChange(false);
            else setPage('menu');
          }}
          style={styles.apply}
        >
          <Text style={styles.applyText}>
            {t('native.sessionOptions.applyDomains', 'Apply {count} domains', { count: current.length })}
          </Text>
        </Pressable>
      );
  }

  const applying = streaming
    ? t('native.sessionOptions.appliesAfterStep', 'Applies after the current step')
    : t('native.sessionOptions.applying', 'Applying…');
  const cues = enabled
    ? new Set([
        ...Object.values(client.errors),
        ...Object.values(client.pending).map((value) => (value === 'Applying…' ? applying : value)),
      ])
    : undefined;
  if (!cues?.size && switchPending(change)) cues?.add(applying);
  return (
    <Sheet open={open} onOpenChange={close}>
      <SessionChoicesView
        {...(!enabled && page === 'profile' && canSwitch
          ? {
              ...profile,
              header: (
                <>
                  {disclosure}
                  {profile.header}
                </>
              ),
            }
          : {
              keep: drafted !== undefined,
              title: page === 'profile' ? t('native.sessionOptions.profile', 'Profile') : title,
              onBack: page === 'menu' ? undefined : back,
              choices,
              onPick,
              header:
                page === 'profile' && canSwitch ? (
                  <>
                    {disclosure}
                    {body}
                  </>
                ) : (
                  body
                ),
              footer,
              empty,
            })}
        offline={offline}
        readOnly={readOnly}
        status={cues ? [...cues].join(' · ') : undefined}
        notice={
          change?.phase === 'failed' ? (
            <SwitchNotice
              key={change.id}
              change={change}
              heldCount={heldCount}
              pending={Boolean(client?.pending.recovery)}
              onRetry={
                readOnly || (change.to.profile && !canSwitch)
                  ? undefined
                  : () => retrySettingsSwitch(sessionId, change.id)
              }
              onDismiss={readOnly ? undefined : () => dismissSettingsSwitch(sessionId, change.id)}
            />
          ) : undefined
        }
      />
    </Sheet>
  );
}

/** Compatibility only: old hosts without the negotiated switch capability. */
function useProfileChoices({
  active,
  sessionId,
  current,
  streaming,
  onBack,
  onApplied,
  onRecover,
}: {
  active: boolean;
  sessionId: string;
  current: string | undefined;
  streaming: boolean;
  onBack: () => void;
  onApplied: () => void;
  onRecover: () => void;
}): ComponentProps<typeof SessionChoicesView> {
  const [catalog, setCatalog] = useState<ProfileCatalog>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [retry, setRetry] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const submitting = useRef(false);

  useEffect(() => {
    if (!active) return;
    submitting.current = false;
    setApplying(false);
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    setError('');
    void loadSessionProfiles(sessionId, request.signal)
      .then((result) => {
        if (request.signal.aborted) return;
        setLoading(false);
        if (result.kind === 'recover') onRecover();
        else if (result.kind === 'ok') setCatalog(result.catalog);
        else setError(result.message);
      })
      .catch(() => {
        if (!request.signal.aborted) {
          setLoading(false);
          setError(t('native.sessionOptions.profilesFailed', 'Could not load profiles. Try again.'));
        }
      });
    return () => request.abort();
  }, [active, sessionId, retry, onRecover]);

  const pick = async (key: string) => {
    const request = controller.current;
    if (!request || request.signal.aborted || submitting.current) return;
    submitting.current = true;
    setApplying(true);
    setError('');
    try {
      const result = await selectSessionProfile(sessionId, key || null, request.signal);
      if (request.signal.aborted) return;
      if (result.kind === 'recover') onRecover();
      else if (result.kind === 'ok') onApplied();
      else setError(result.message);
    } catch {
      if (!request.signal.aborted)
        setError(
          t(
            'native.sessionOptions.profileApplyFailed',
            'Could not apply the profile. Check the current profile before trying again.',
          ),
        );
    } finally {
      if (!request.signal.aborted) {
        submitting.current = false;
        setApplying(false);
      }
    }
  };
  const choices =
    loading && !catalog && !error ? [] : profileChoices(catalog ?? { profiles: [], readiness: 'ready' }, current);
  const applyingText = streaming
    ? t('native.sessionOptions.appliesAfterStep', 'Applies after the current step')
    : t('native.sessionOptions.applyingProfile', 'Applying profile');
  return {
    title: t('native.sessionOptions.profile', 'Profile'),
    onBack: () => {
      controller.current?.abort();
      onBack();
    },
    choices: choices.map((choice) => ({ ...choice, disabled: applying })),
    onPick: (key) => void pick(key),
    keep: applying,
    header:
      loading && !catalog && !error ? (
        <View style={styles.waiting}>
          <Spinner size="small" color="dim" label={t('native.sessionOptions.loadingProfiles', 'Loading profiles')} />
        </View>
      ) : undefined,
    footer:
      applying || (loading && catalog) || error || catalog?.readiness === 'unavailable' ? (
        <View>
          {applying ? <Spinner size="small" color="dim" label={applyingText} /> : null}
          {applying ? <Text style={styles.meta}>{applyingText}</Text> : null}
          {loading && catalog ? (
            <Spinner size="small" color="dim" label={t('native.sessionOptions.loadingProfiles', 'Loading profiles')} />
          ) : null}
          {error ? (
            <Text style={styles.meta} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          {catalog?.readiness === 'unavailable' ? (
            <Text style={styles.meta}>
              {t('native.sessionOptions.someUnavailable', 'Some profiles are unavailable.')}
            </Text>
          ) : null}
          {error || catalog?.readiness === 'unavailable' ? (
            <Button variant="secondary" disabled={loading || applying} onPress={() => setRetry(retry + 1)}>
              {t('native.common.retry', 'Retry')}
            </Button>
          ) : null}
        </View>
      ) : undefined,
  };
}

function selectionValues(
  page: { axis: string } | undefined,
  selection: ReturnType<typeof parseSelection>,
  axes: ReturnType<typeof selectionAxes>,
): readonly string[] {
  if (page === undefined) return [];
  if (page.axis === 'preset') return selection.preset ? [selection.preset] : [];
  return axes.find((axis) => axis.name === page.axis)?.values ?? [];
}
