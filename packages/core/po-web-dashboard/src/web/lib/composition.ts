import type {
  ActivityGroupContribution,
  DockFaceContribution,
  FileLinkMention,
  ModeContribution,
  SelectionAxisContribution,
  SessionTransientTabRequest,
  SlotDeclaration,
  TransientTab,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { t, useT } from '@agimon-ai/po-core/web';
import { AudioLinesIcon, HelpIcon, ListIcon, TargetIcon } from '@agimon-ai/po-web-components/icons';
import { useCallback, useSyncExternalStore } from 'react';

import type { ModeProjection, ModeRecordProjection } from '../../types/hub';
import {
  isDesktopClient,
  pluginActivityGroups,
  pluginDockFaces,
  pluginFileLinks,
  pluginModes,
  pluginSelectionAxes,
  slotFills,
  subscribeWebPluginRegistry,
  webPluginRegistryRevision,
} from './pluginRegistry';
import { stripAnsi } from './statusLine';

export interface SelectionAxis {
  name: string;
  command: string;
  /** The current selections, empty while the session reports none; one at most unless multi. */
  values: string[];
  emptyLabel: string;
  multi: boolean;
}

const AXIS_LIST_SEPARATOR = ',';

/**
 * The fallback axis table for the packaged bundle; a synced bundle carries
 * each axis as its owning package's plugin declaration, and the registry
 * list wins whenever any plugin declares one. Exported only so the workspace
 * composition test can hold it equal to what the packages declare.
 */
export const PACKAGED_SELECTION_AXES: readonly SelectionAxisContribution[] = [
  { name: 'profile', command: 'profile', statusKey: 'po-profile', emptyLabel: 'None', order: 10 },
  { name: 'domains', command: 'domains', statusKey: 'po-domain', emptyLabel: 'no domains', multi: true, order: 20 },
];

/**
 * The declared axes the session actually offers: an axis whose status key
 * the session never published stays off the bar entirely, which is how a
 * package withholds its axis when there is nothing to select.
 */
export function selectionAxes(statuses: Record<string, string>): SelectionAxis[] {
  const declared = pluginSelectionAxes();
  const sources: readonly SelectionAxisContribution[] = declared.length > 0 ? declared : PACKAGED_SELECTION_AXES;
  return sources.flatMap((source) => {
    const raw = statuses[source.statusKey];
    if (raw === undefined) return [];
    const multi = source.multi === true;
    const values = (multi ? stripAnsi(raw).split(AXIS_LIST_SEPARATOR) : [stripAnsi(raw)])
      .map((value) => value.trim())
      .filter(Boolean);
    return [
      {
        name: source.name,
        command: source.command,
        values,
        emptyLabel: source.translateEmptyLabel?.(t) ?? source.emptyLabel,
        multi,
      },
    ];
  });
}

export type ModeAvailability = 'unavailable' | 'off' | 'on';

export interface Mode {
  name: string;
  /** The catalog id /mode accepts; the display name until the catalog reports. */
  id: string;
  /** Leader Space key path, as the TUI documents it. */
  keys: string;
  availability: ModeAvailability;
  /** What the mode itself is reporting while on. */
  detail: string;
  /** Activity group to focus instead of invoking the mode command from the cockpit. */
  activityGroup?: string;
  /** The mark the mode's package declares; the host draws a generic one without it. */
  icon?: ModeContribution['icon'];
  /** The action that flips the row in one click, when the mode offers it without input. */
  toggle?: ModeToggleAction;
  /**
   * Why the mode cannot be driven from here, in the words of the mode itself.
   * Empty when it can. A mode may be installed and still refuse a cockpit:
   * autonomous voice captures from the terminal's own microphone, which a
   * browser talking to a headless agent does not have.
   */
  unavailableReason: string;
}

export interface ModeSource {
  name: string;
  /** The catalog mode this row drives, when the runtime registers it under another id. */
  modeId?: string;
  /** Leader Space key path, as the TUI documents it. */
  keys: string;
  /** Activity group to focus instead of invoking the mode command from the cockpit. */
  activityGroup?: string;
  icon?: ModeContribution['icon'];
  statusKey?: string;
  widgetKey?: string;
  hideWhenMissing?: boolean;
  desktopOnly?: boolean;
}

/**
 * The fallback mode table for the packaged bundle.
 *
 * A synced bundle carries each mode as its package's own web plugin
 * contribution, and the registry list wins whenever any plugin declares one.
 * This literal survives only so the built-in-only bundle keeps rendering the
 * modes Po ships; help is listed without a signal on purpose: it
 * registers no footer entry, so the cockpit reports it as unavailable rather
 * than guessing it is off. Exported only for the workspace composition test.
 */
export const PACKAGED_MODES: readonly ModeSource[] = [
  { name: 'help', keys: 'h e', icon: HelpIcon },
  { name: 'plan', keys: 'p e', statusKey: 'plan-mode', icon: ListIcon },
  { name: 'goal', keys: 'g e', statusKey: 'goal', icon: TargetIcon },
  // `v e` drives autonomous capture, which the runtime registers as 'voice-auto'.
  { name: 'voice', modeId: 'voice-auto', keys: 'v e', statusKey: 'po-voice', icon: AudioLinesIcon },
  {
    name: 'computer use',
    modeId: 'computer-use',
    keys: 'c e',
    statusKey: 'po-computer-use-mode',
    hideWhenMissing: true,
  },
];

/** What a mode's own package declares about how its row looks and where it leads. */
function presented(source: ModeSource | undefined): Pick<Mode, 'activityGroup' | 'icon'> {
  return {
    ...(source?.activityGroup === undefined ? {} : { activityGroup: source.activityGroup }),
    ...(source?.icon === undefined ? {} : { icon: source.icon }),
  };
}

export type ModeToggleAction = string;

/** The one-click action for a mode: an enabled, input-free activate when off, or deactivate/end when on. */
export function modeToggle(mode: ModeRecordProjection): ModeToggleAction | undefined {
  const intent = mode.activation === 'inactive' ? 'activate' : 'deactivate';
  return mode.actions.find(
    (action) => (action.transition ?? action.id) === intent && action.enabled && !action.needsInput,
  )?.id;
}

/** The declared source a catalog mode corresponds to, by id, id stem, or label. */
function sourceFor(sources: readonly ModeSource[], mode: ModeRecordProjection): ModeSource | undefined {
  const candidates = new Set([mode.id.toLowerCase(), mode.id.toLowerCase().split('.')[0], mode.label.toLowerCase()]);
  return sources.find((source) =>
    [source.name, source.modeId].some((identity) => identity !== undefined && candidates.has(identity.toLowerCase())),
  );
}

/**
 * Catalog-backed rows: the runtime's own activation state per mode, with the
 * declared leader keys attached where a plugin documents them. Declared modes
 * the catalog does not know are still listed, as unavailable, so a mode that
 * is missing from a composition stays visible rather than silently gone.
 */
function catalogModes(sources: readonly ModeSource[], projection: ModeProjection): Mode[] {
  const rows: Mode[] = projection.modes
    .filter((mode) => !sourceFor(sources, mode)?.desktopOnly || isDesktopClient())
    .map((mode) => {
      const source = sourceFor(sources, mode);
      const on = mode.activation !== 'inactive';
      // The catalog says per action whether it can run here and why not. A mode
      // with nothing runnable is offered as a row that cannot be clicked rather
      // than one that answers "no actions available" after the fact.
      const blocked = mode.actions.length > 0 && mode.actions.every((action) => !action.enabled);
      const reason = blocked ? (mode.actions.find((action) => action.disabledReason)?.disabledReason ?? '') : '';
      const toggle = modeToggle(mode);
      return {
        name: source?.name ?? mode.label.toLowerCase(),
        id: mode.id,
        keys: source?.keys ?? '',
        availability: blocked && !on ? 'unavailable' : on ? 'on' : 'off',
        ...presented(source),
        ...(toggle ? { toggle } : {}),
        detail: mode.detail ?? (mode.activation === 'activating' ? 'activating' : ''),
        unavailableReason: reason,
      };
    });
  const seen = new Set(rows.map((row) => row.name));
  for (const source of sources) {
    if (source.hideWhenMissing === true || (source.desktopOnly && !isDesktopClient())) continue;
    if (!seen.has(source.name)) {
      rows.push({
        name: source.name,
        id: source.modeId ?? source.name,
        keys: source.keys,
        availability: 'unavailable',
        ...presented(source),
        detail: '',
        unavailableReason: 'No package in this session registers this mode.',
      });
    }
  }
  return rows;
}

export function resolveModes(
  statuses: Record<string, string>,
  widgets: readonly string[],
  projection: ModeProjection | null = null,
): Mode[] {
  const declared = pluginModes();
  const sources: readonly ModeSource[] = declared.length > 0 ? declared : PACKAGED_MODES;
  if (projection) return catalogModes(sources, projection);
  return sources.flatMap((source) => {
    if (source.desktopOnly && !isDesktopClient()) return [];
    if (source.statusKey !== undefined) {
      const raw = statuses[source.statusKey];
      if (raw === undefined) {
        if (source.hideWhenMissing === true) return [];
        return [
          {
            name: source.name,
            id: source.modeId ?? source.name,
            keys: source.keys,
            availability: 'unavailable' as const,
            ...presented(source),
            detail: '',
            unavailableReason: 'This session has not reported the mode.',
          },
        ];
      }
      const detail = stripAnsi(raw).trim();
      return {
        name: source.name,
        id: source.modeId ?? source.name,
        keys: source.keys,
        availability: detail ? ('on' as const) : ('off' as const),
        ...presented(source),
        detail,
        unavailableReason: '',
      };
    }
    if (source.widgetKey !== undefined && widgets.includes(source.widgetKey)) {
      return {
        name: source.name,
        id: source.modeId ?? source.name,
        keys: source.keys,
        availability: 'off' as const,
        ...presented(source),
        detail: '',
        unavailableReason: '',
      };
    }
    return {
      name: source.name,
      id: source.name,
      keys: source.keys,
      availability: 'unavailable' as const,
      ...presented(source),
      detail: '',
      unavailableReason: 'This session has not reported the mode.',
    };
  });
}

export interface ActivityGroup {
  name: string;
  keys: string;
  /** The heading visual its package declares; the dock draws a generic one without it. */
  icon?: ActivityGroupContribution['icon'];
  /** The heading text its package declares; the host sentence-cases the name without it. */
  label?: string;
  /** What the publishing extension is reporting, empty when it reports nothing. */
  summary: string;
  active: boolean;
  marksBackgroundWork?: boolean;
  collapsible?: boolean;
  /** The temporary tab the group's name opens, when its package declares one. */
  transientTab?: () => TransientTab;
  /** Keeps the group visible below the dock's scrolling ordinary groups. */
  placement?: 'bottom';
}

/** True when a group represents active background work rather than a waiting human decision. */
export function isBackgroundBusy(group: Pick<ActivityGroup, 'active' | 'marksBackgroundWork'>): boolean {
  return group.active && group.marksBackgroundWork !== false;
}

/** Subscribe to package-owned activity sources, rewiring when the focused composition changes. */
export function subscribeActivitySources(listener: () => void, sessionId?: string | null): () => void {
  let subscriptions: (() => void)[] = [];
  const unsubscribeSources = (): void => {
    subscriptions.forEach((unsubscribe) => unsubscribe());
    subscriptions = [];
  };
  const subscribeSources = (): void => {
    subscriptions = pluginActivityGroups(sessionId).flatMap((source) => [
      ...(source.activeSource ? [source.activeSource.subscribe(listener)] : []),
      ...(source.visibility ? [source.visibility.subscribe(listener)] : []),
    ]);
  };
  subscribeSources();
  const unsubscribeRegistry = subscribeWebPluginRegistry(() => {
    unsubscribeSources();
    subscribeSources();
    listener();
  });
  return () => {
    unsubscribeRegistry();
    unsubscribeSources();
  };
}

function activitySourceFingerprint(sessionId: string | null): string {
  const activeSources = pluginActivityGroups(sessionId)
    .map((source) =>
      [source.activeSource?.isActive(sessionId) === true, source.visibility?.isVisible(sessionId) !== false].join(':'),
    )
    .join('');
  return `${webPluginRegistryRevision()}:${activeSources}`;
}

/**
 * The groups available in this plugin composition. Status and widget signals
 * reveal legacy groups. A package-owned active source also reveals its group,
 * including while idle, so the section can remain a stable launcher unless it
 * opts into `hideWhenEmpty`.
 *
 * A group that declared `hideWhenEmpty` goes away once its session stops
 * reporting. Clearing a status reaches the page as an empty string rather than
 * an absent key, because the same map tells the selection bar which modes
 * exist and an absent key means "not reported" there. Emptiness is read here,
 * where only the dock is looking.
 */
export function activityGroups(
  statuses: Record<string, string>,
  widgets: readonly string[],
  sessionId: string | null = null,
  translate: typeof t = t,
  projection: ModeProjection | null = null,
): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  for (const source of pluginActivityGroups(sessionId)) {
    if (source.visibility?.isVisible(sessionId) === false) continue;
    const modeActive =
      source.requiredMode !== undefined &&
      projection?.modes.some(
        (mode) =>
          mode.id === source.requiredMode &&
          (mode.activation === 'activating' || mode.activation === 'active' || mode.activation === 'deactivating'),
      ) === true;
    const sourceActive = source.activeSource?.isActive(sessionId) === true;
    if (source.requiredMode && !modeActive && !sourceActive) continue;
    const tab = source.transientTab === undefined ? {} : { transientTab: source.transientTab };
    const placement = {
      ...(source.placement === undefined ? {} : { placement: source.placement }),
      ...(source.marksBackgroundWork === false ? { marksBackgroundWork: false } : {}),
      ...(source.collapsible === false ? { collapsible: false } : {}),
      ...(source.icon === undefined ? {} : { icon: source.icon }),
      ...(source.label === undefined
        ? {}
        : { label: typeof source.label === 'function' ? source.label(translate) : source.label }),
    };
    if (source.statusKey !== undefined && statuses[source.statusKey] !== undefined) {
      const summary = stripAnsi(statuses[source.statusKey] ?? '').trim();
      const active =
        source.activeSource?.isActive(sessionId) ?? (source.marksBackgroundWork !== false && summary.length > 0);
      if (summary.length === 0 && source.hideWhenEmpty === true && !active) continue;
      groups.push({ name: source.name, keys: source.keys, summary, active, ...tab, ...placement });
      continue;
    }
    if (source.widgetKeys !== undefined && source.widgetKeys.some((key) => widgets.includes(key))) {
      const activeKeys = source.activeWidgetKeys ?? source.widgetKeys;
      const active =
        source.activeSource?.isActive(sessionId) ??
        (source.marksBackgroundWork !== false && activeKeys.some((key) => widgets.includes(key)));
      groups.push({ name: source.name, keys: source.keys, summary: '', active, ...tab, ...placement });
      continue;
    }
    if (source.activeSource !== undefined || source.requiredMode) {
      const active = source.activeSource?.isActive(sessionId) ?? false;
      if (source.hideWhenEmpty === true && !active) continue;
      groups.push({
        name: source.name,
        keys: source.keys,
        summary: '',
        active,
        ...tab,
        ...placement,
      });
    }
  }
  return groups;
}

/** Explicit launchers remain reachable without a card. Scroll-only destinations need a visible card. */
export function resolveActivityDestination(groups: readonly ActivityGroup[], destination: string, sessionId: string) {
  const launcher = pluginActivityGroups(sessionId).find((group) => group.name === destination && group.transientTab);
  return launcher ?? groups.find((group) => group.name === destination);
}

/** Find the activity group that declared ownership of a notification `ref.kind`. */
export function resolveActivityNoticeGroup(sessionId: string, refKind: string): ActivityGroupContribution | undefined {
  return pluginActivityGroups(sessionId).find((group) => group.noticeRefKinds?.includes(refKind));
}

/** Build the transient-tab resolve request for a notification ref targeting an activity group. */
export function noticeFocusTransientTabRequest(
  groupId: string,
  refKind: string,
  refId: string,
): SessionTransientTabRequest {
  return {
    version: 1,
    groupId,
    descriptor: {
      v: 1,
      kind: refKind,
      params: { focus: refId },
    },
  };
}

/** Dock faces update when the active session composition changes. */
export function useDockFaces(sessionId: string | null): readonly DockFaceContribution[] {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision, webPluginRegistryRevision);
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = pluginDockFaces(sessionId).flatMap((face) =>
        face.visibility ? [face.visibility.subscribe(listener)] : [],
      );
      return () => releases.forEach((release) => release());
    },
    [sessionId],
  );
  const snapshot = () =>
    pluginDockFaces(sessionId)
      .map((face) => (face.visibility?.isVisible(sessionId) !== false ? '1' : '0'))
      .join('');
  useSyncExternalStore(subscribe, snapshot, snapshot);
  return pluginDockFaces(sessionId).filter((face) => face.visibility?.isVisible(sessionId) !== false);
}

/** Each face's badge count for the session, re-read when a face reports a change. */
export function useDockFaceBadges(
  faces: readonly DockFaceContribution[],
  sessionId: string | null,
): Readonly<Record<string, number>> {
  const subscribe = (listener: () => void) => {
    const releases = faces.flatMap((face) => (face.badge ? [face.badge.subscribe(listener)] : []));
    return () => releases.forEach((release) => release());
  };
  // A string snapshot keeps useSyncExternalStore stable between unrelated renders.
  const snapshot = () =>
    faces.map((face) => `${face.id}=${face.badge ? Math.max(0, face.badge.count(sessionId)) : 0}`).join('\n');
  const counts = useSyncExternalStore(subscribe, snapshot, snapshot);
  return Object.fromEntries(
    counts
      .split('\n')
      .filter(Boolean)
      .map((entry) => {
        const separator = entry.lastIndexOf('=');
        return [entry.slice(0, separator), Number(entry.slice(separator + 1))];
      }),
  );
}

/** Activity groups that update when either host signals or a plugin's session store changes. */
export function useActivityGroups(
  statuses: Record<string, string>,
  widgets: readonly string[],
  sessionId: string | null,
  projection: ModeProjection | null = null,
): ActivityGroup[] {
  const subscribe = useCallback((listener: () => void) => subscribeActivitySources(listener, sessionId), [sessionId]);
  useSyncExternalStore(
    subscribe,
    () => activitySourceFingerprint(sessionId),
    () => activitySourceFingerprint(sessionId),
  );
  const translate = useT();
  return activityGroups(statuses, widgets, sessionId, translate, projection);
}

/** The tab one path opens, or undefined when no installed plugin recognises it. */
export type FileLinkResolver = (path: string) => TransientTab | undefined;

interface FileLinkModes {
  active(sessionId: string | null): readonly string[];
  subscribe(sessionId: string | null, listener: () => void): () => void;
}
let fileLinkModes: FileLinkModes | undefined;
const modeBindings = new Set<() => void>();

/** Binds host session facts without making the composition library own session state. */
export function bindFileLinkModes(source: FileLinkModes): () => void {
  fileLinkModes = source;
  modeBindings.forEach((listener) => listener());
  return () => {
    if (fileLinkModes !== source) return;
    fileLinkModes = undefined;
    modeBindings.forEach((listener) => listener());
  };
}
function subscribeFileLinks(sessionId: string | null, listener: () => void): () => void {
  let unsubscribeModes = fileLinkModes?.subscribe(sessionId, listener);
  const rebindModes = () => {
    unsubscribeModes?.();
    unsubscribeModes = fileLinkModes?.subscribe(sessionId, listener);
    listener();
  };
  modeBindings.add(rebindModes);
  let subscriptions: (() => void)[] = [];
  const unsubscribeSources = (): void => {
    subscriptions.forEach((unsubscribe) => unsubscribe());
    subscriptions = [];
  };
  const subscribeSources = (): void => {
    subscriptions = pluginFileLinks().map((source) => source.subscribe(listener));
  };
  subscribeSources();
  const unsubscribeRegistry = subscribeWebPluginRegistry(() => {
    unsubscribeSources();
    subscribeSources();
    listener();
  });
  return () => {
    modeBindings.delete(rebindModes);
    unsubscribeModes?.();
    unsubscribeRegistry();
    unsubscribeSources();
  };
}

function activeFileLinkSources(sessionId: string | null) {
  const enabled = new Set(fileLinkModes?.active(sessionId) ?? []);
  return pluginFileLinks(sessionId).filter(
    (source) => source.requiredMode === undefined || enabled.has(source.requiredMode),
  );
}

function fileLinkFingerprint(sessionId: string | null): string {
  const sourceFingerprints = activeFileLinkSources(sessionId)
    .map((source) => `${source.requiredMode ?? ''}:${source.fingerprint(sessionId)}`)
    .join('\n');
  return `${webPluginRegistryRevision()}:${sourceFingerprints}`;
}

function fileLinkSlotData(sessionId: string | null): WebPluginSlotProps['slotData'] | undefined {
  if (sessionId === null) return undefined;
  return <Data>(declaration: SlotDeclaration<Data>) =>
    slotFills(declaration.slot, sessionId).flatMap((fill) =>
      fill.data === undefined
        ? []
        : [{ pluginId: fill.pluginId, id: fill.id, order: fill.order, data: fill.data as Data }],
    );
}

/**
 * The tab a path opens, from the first source that claims it.
 *
 * A path no source claims is not a link. The host cannot tell a file name from
 * a class name, and the plugin that tracks the session's files can, so the
 * decision belongs there rather than in a heuristic here.
 */
export function fileLinkFor(sessionId: string | null, path: string): TransientTab | undefined {
  const slotData = fileLinkSlotData(sessionId);
  for (const source of activeFileLinkSources(sessionId)) {
    const tab = source.resolve(sessionId, path, slotData);
    if (tab !== undefined) return tab;
  }
  return undefined;
}

/** References plugins that own a path namespace offer for an `@` being typed, such as `artifact:plan.md`. */
export function fileLinkMentions(sessionId: string, query: string): FileLinkMention[] {
  return activeFileLinkSources(sessionId).flatMap((source) => source.mentions?.(sessionId, query) ?? []);
}

/**
 * The tab a path the caller is sure about opens: a tool call's path argument,
 * not a token spotted in prose.
 *
 * A source that offers `openPath` answers here, and it may claim a file the
 * session never changed, which `resolve` deliberately will not. Sources
 * without it fall back to the same guess prose gets.
 */
export function fileTabForPath(sessionId: string | null, path: string): TransientTab | undefined {
  const slotData = fileLinkSlotData(sessionId);
  for (const source of activeFileLinkSources(sessionId)) {
    const tab = source.openPath?.(sessionId, path, slotData) ?? source.resolve(sessionId, path, slotData);
    if (tab !== undefined) return tab;
  }
  return undefined;
}
/**
 * Resolves the paths a message names against the plugins that track them.
 *
 * The resolver's identity is stable while the linkable set is, so a component
 * that hands it to a renderer does not rebuild that renderer on every frame of
 * a streaming reply.
 */
export function useFileLinks(sessionId: string | null): FileLinkResolver {
  const fingerprint = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeFileLinks(sessionId, listener), [sessionId]),
    () => fileLinkFingerprint(sessionId),
    () => fileLinkFingerprint(sessionId),
  );
  return useCallback(
    (path: string) => fileLinkFor(sessionId, path),
    // The fingerprint is the dependency: the same path resolves differently
    // once the session's set of tracked files changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fingerprint is a deliberate identity buster, not a value the callback reads.
    [sessionId, fingerprint],
  );
}
