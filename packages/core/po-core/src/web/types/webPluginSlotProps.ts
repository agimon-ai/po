import type { ComponentType, ReactNode } from 'react';

import type { BrowserRealtimeOptions } from '../services/browserRealtimeDefinitions';
import type {
  TransientTab,
  SessionTransientTabRequest,
  TransientTabResolveContext,
  TransientTabResolveResult,
  TransientTabRetarget,
} from './webPluginContributions';
import type * as Session from './webPluginSession';
import type { WebPluginSessionOption, OpenSettingsOptions, SettingsPanelProps } from './webPluginSettings';

export type {
  TransientTab,
  SessionTransientTabRequest,
  TransientTabResolveContext,
  TransientTabResolveResult,
  TransientTabRetarget,
  PluginRestoreDescriptor,
} from './webPluginContributions';

/** What a panel puts in its native tab screen's top bar, under and beside the tab label. */
export interface TabHeader {
  /** One quiet line under the label, such as `Image · 18 KB`. */
  subtitle?: string;
  /** One trailing control, usually an icon button. */
  action?: ReactNode;
}
/**
 * The package that owns the session files decides which paths open in which tabs.
 * The host links only tokens this source claims, leaving class names and globs plain.
 */
export interface FileLinkSource {
  /** This source only claims paths while the named mode is active. */
  requiredMode?: string;
  /** Notifies while a message is on screen and the linkable set changes. */
  subscribe(listener: () => void): () => void;
  /** Changes only when the session's linkable set does; the host re-reads on a change. */
  fingerprint(sessionId: string | null): string;
  /** The tab this path opens, or undefined when the source does not recognise it. */
  resolve(sessionId: string | null, path: string, slotData?: WebPluginSlotProps['slotData']): TransientTab | undefined;
  /**
   * Open a known file path, such as a read or write argument, without guessing
   * whether it names a file. The host falls back to resolve when omitted.
   */
  openPath?(
    sessionId: string | null,
    path: string,
    slotData?: WebPluginSlotProps['slotData'],
  ): TransientTab | undefined;
  /**
   * References this source resolves that match an `@` the person is typing,
   * such as `artifact:plan.md`, offered beside the workspace's files. Kept
   * short: the composer shows only a handful of suggestions.
   */
  mentions?(sessionId: string, query: string): readonly Session.FileLinkMention[];
}
/** Actionable items independent of background work and card visibility. */
export interface ActivityAttentionCountSource {
  subscribe(sessionId: string, listener: () => void): () => void;
  getSnapshot(sessionId: string): number;
}

/** Target a verified entry in its owning session, never the currently focused row. */
export interface TranscriptEntryBridge {
  /** A mounted request can provide an accessible focus target. Clear it on recycling. */
  registerTarget?(sessionId: string, requestId: string, focus: (() => void) | null): void;
  /** Find the verified transcript entry for a feature-owned request, if loaded. */
  resolve?(sessionId: string, requestId: string): string | undefined;
  subscribe(sessionId: string, entryId: string, listener: () => void): () => void;
  /** True only while intersecting the active reading viewport, not during measurement or overscan. */
  isVisible(sessionId: string, entryId: string): boolean;
  /** Resolve false when the host cannot reveal and focus the entry. Keep alternative access available. */
  focus(sessionId: string, entryId: string): Promise<boolean>;
}

export interface WebPluginSlotProps {
  /** Bound to the host displaying this Home, never to the focused session. */
  homeInvoke?: (
    call: { mount: { scope: 'host' }; service: string; method: string; input: unknown },
    signal?: AbortSignal,
  ) => Promise<unknown>;
  homeRevision?: number;
  homeSnapshot?: import('../../schemas/home').HomeSnapshot;
  /** A selection to confirm in the dock. Never permission to activate audio. */
  outbackVoiceMode?: 'daily' | 'live';
  outbackVoiceSessionName?: string;
  /** Autonomous voice is controlled outside the composer. Keep only idle dictation here. */
  externalVoiceControls?: boolean;
  toolInteraction?: Session.ToolInteractionMode;
  ownerLiveStatus?: Session.SessionLiveStatus;
  resolveSessionLiveStatus?: (sessionId: string) => Session.SessionLiveStatus | undefined;
  renderChildConversation?: (spec: Session.ChildConversationSpec) => ReactNode;
  /** Atomically change the source and composer. Omitted fields persist, null clears. */
  retargetTransientTab?: (tabId: string, patch: TransientTabRetarget) => void;
  updateTransientTabLabel?: (tabId: string, label: string) => void;
  transcriptEntry?: TranscriptEntryBridge;
  sessionId: string | null;
  compacting?: boolean;
  /** Host-confirmed visibility of this mounted surface. Omitted means unknown, not visible. */
  surfaceVisible?: boolean;
  /** Caller-specific write permission for this session. Omitted or false is read-only. */
  canInteract?: boolean;
  /** Identity-only auth generation for this host/account; changes on actor switch or host auth owner replacement. */
  authGeneration?: string;
  /** Host-reserved child setup associated with the targeted parent card. */
  sessionReservationId?: string;
  holdSessionChannelTypes?: (sessionId: string, types: readonly string[]) => () => void;
  /** Retains and optionally observes result channels without loading or focusing the target's composition. */
  holdSessionChannels?: (sessionId: string, receive?: (frame: Record<string, unknown>) => void) => () => void;
  /** Voice-only lifetime: channels, an already loaded composition, and background connectivity. */
  holdVoiceSession?: (sessionId: string) => () => void;
  /** App-owned, serialized takeover: stop the previous owner completely before starting the next. */
  runNativeVoice?: (
    start: (signal?: AbortSignal) => Promise<void>,
    stop: () => Promise<void>,
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Host navigation for the target session; null returns to the conversation tab. */
  openTab: (tabId: string | null) => void;
  /** Opens the conversation beside this panel with the prompt focused. When absent, the host offers its own way in. */
  openConversation?: () => void;
  /** Opens the dock and selects one of its faces, such as a plugin's own dock face. Absent in hosts without a dock. */
  openDockFace?: (faceId: string) => void;
  /**
   * Host navigation to another session the page lists, such as a child session
   * this plugin started. Absent in hosts without session navigation.
   */
  openSession?: (
    sessionId: string,
    options?: { destination?: string; dockFace?: string; transientTab?: SessionTransientTabRequest },
  ) => void;
  supportsSessionTransientTab?: true;
  /** True when `openSession(id, { destination })` routes to that session destination. */
  supportsSessionDestination?: true;
  /** True when `openSession(id, { dockFace })` opens the target session's dock on that face. */
  supportsSessionDockFace?: true;
  /** Opens the host's Home view (optionally focused on approvals for a specific host). */
  openHome?: (options?: { section?: 'approvals'; hostId?: string }) => void;
  /**
   * Starts a new chat with `profile` in this surface's workspace when `workspaceId` is a non-session
   * workspace, or a plain general chat on the computer this surface belongs to otherwise, then opens it.
   * Answers an error message when it could not. Absent in hosts that cannot start sessions here.
   */
  startChat?: (profile: string) => Promise<string | undefined>;
  /**
   * Opens the host's Create assistant dialog or sheet pre-selected with `profile` in the current host or workspace scope.
   * Absent in hosts that cannot launch assistants from a plugin page.
   */
  createAssistant?: (profile: string) => void;
  /**
   * The other live sessions a host server method can reach, in rail order, read when called.
   * Absent in hosts without a session list.
   */
  listSessions?: () => readonly WebPluginSessionOption[];
  /**
   * Host navigation to a settings page, such as a sign-in a plugin needs. The host
   * ignores a section id it does not know. Hosts may honor the optional anchor
   * and provider id. Absent in hosts without settings.
   */
  openSettings?: (section: string, options?: OpenSettingsOptions) => void;
  /**
   * Host navigation to a plugin page at `/page/<pageId>`, drawn by the `page` fill with
   * that id. Supports host-qualified `<hostId>/<pageId>` routes (resolved against that host's
   * fills without leaking an unrelated workspaceId; collapses to `<pageId>` when `<hostId>` is
   * the shell's default host) and binds unqualified `space` to the default host. The host ignores
   * an id no fill claims (or emits a notice for unavailable host-qualified Space). Absent in hosts
   * without pages. `itemId` opens one item of that page, which the page reads as `pageItemId`.
   */
  openPage?: (pageId: string, itemId?: string) => void;
  /** Target item in the current plugin page, when navigation opened a detail. */
  pageItemId?: string;
  /** Optional validated sub-tab in the current plugin page (for example `organization` on Profiles). */
  pageTab?: string;
  /**
   * Po Cloud as a host beside this one: present while this Po is signed in to Po Cloud (Po Desktop),
   * absent on Po Cloud's own pages and when signed out. Address it with
   * `browserTransportForHost(PO_CLOUD_HOST_ID)`; its session ids are qualified with that host id.
   */
  poCloud?: { label: string };
  /** The workspace whose dashboard the host is rendering, independent of session focus. */
  workspaceId?: string;
  /** Session API paths contain the owning workspace and session, including any host qualification. */
  sessionApiTransport?: import('../services/apiClient').ApiTransport;
  /** API access bound to this dashboard or page's owning computer, not to the focused session. */
  dashboardApi?: {
    readonly key: string;
    readonly workspaceId?: string;
    readonly request: SettingsPanelProps['request'];
  };
  /** Current Po Cloud account owner key for isolating cloud-host drafts across account switches. */
  draftOwnerKey?: string | null;
  /** Strict origin-bound transport for Space requests; never falls back to defaultHostId when unpaired. */
  spaceTransport?: Session.SpaceTransportBinding;
  /** Optional shell-owned navigation row. Page fills supply their title and controls, not a second heading. */
  renderPageHeader?: (options: { title: string; navigation?: ReactNode; actions?: ReactNode }) => ReactNode;
  /** Hosts supplying this plugin page, enabling an interactive host switcher when more than one host is present. */
  pageHosts?: readonly { readonly id: string; readonly label: string }[];
  /** Switches the active plugin page to another host's qualified route. */
  switchHostPage?: (hostId: string) => void;
  /** Shell-owned handoff to open a Space item in an existing or newly created session for authoring. */
  openSpaceItemInSession?: (request: Session.SpaceHandoffRequest) => Promise<Session.SpaceHandoffOutcome>;
  /** Host navigation to a workspace dashboard. Absent in hosts without workspace pages. */
  openWorkspace?: (workspaceId: string) => void;
  /** The plugin page the host shows, so an entry that opens it can mark itself current. */
  activePageId?: string;
  /** Opens the tab for the focused session, or focuses it when one with the same id is already open. */
  openTransientTab: (tab: TransientTab) => void;
  closeTransientTab: (tabId: string) => void;
  /** Updates a runtime tab's conversation target without replacing its panel or navigating. */
  setTransientTabSession?: (tabId: string, targetSessionId: string | undefined, retainComposer: boolean) => void;
  /**
   * Fills the native top bar of the tab screen this panel is shown in: a quiet line under
   * the tab label and one trailing action. Absent outside a native tab screen and in older
   * hosts, where a panel draws its own header instead.
   */
  setTabHeader?: (header: TabHeader) => void;
  /**
   * The native dock's tab strip, given only to a face that sets `ownsScroll`. That panel
   * is then the sheet's only vertical scroll owner and draws this first in its list.
   */
  dockHeader?: ReactNode;
  /**
   * The tab a file path opens, or undefined when no installed plugin can show
   * it. A component that names a file it is certain about, such as a tool
   * call's path argument, renders a link when this answers and plain text when
   * it does not. An explicit target lets aggregate surfaces resolve a file
   * in its owning session without changing focus.
   */
  fileTabFor: (path: string, targetSessionId?: string) => TransientTab | undefined;
  /**
   * The host's live conversation view of one thread of the focused session,
   * rendered like the session's own timeline and subscribed while mounted. A
   * The server-owned channel source names the thread's journal.
   */
  renderThread: (threadId: string, options?: Session.ThreadViewOptions) => ReactNode;
  /** The host's compact live session activity view, or nothing before the host binds it. */
  renderSessionActivity?: () => ReactNode;
  /**
   * The host's live conversation view of another session, such as a child session a
   * plugin started, drawn like that session's own timeline. The host subscribes to the
   * session while the view is mounted, without focusing it.
   */
  renderSessionTranscript?: (sessionId: string, options?: Session.ThreadViewOptions) => ReactNode;
  /** Isolated, self-contained story HTML. Credentials and remote resources stay outside the content. */
  renderStoryPreview?: (request: {
    key: string;
    html: string;
    title: string;
    onCapture?: (image: Pick<Session.ComposerCapture, 'data' | 'mimeType'>) => void;
    /** Receives a live inspect handle once the preview loads, and `undefined` whenever it goes stale. */
    onInspectReady?: (handle: Session.StoryPreviewInspectHandle | undefined) => void;
  }) => ReactNode;
  /** Isolated HTML file content, rendered without scripts or network access. */
  renderFilePreview?: (request: { key: string; html: string; title: string }) => ReactNode;
  /** Host-isolated MCP App for a persisted tool result in this session. */
  renderMcpApp?: (request: { key: string; toolCallId: string }) => ReactNode;
  nativeAuthor?: Session.NativeAuthorHost;
  /** Bounded sealed media bytes. The host validates the MIME type and never fetches the optional path. */
  /** Package-bound sealed reads only. The host owns user-picked file IO, never transport. */
  nativeSaveFile?: (request: {
    name: string;
    mimeType: string;
    size: number;
    signal?: AbortSignal;
    read: (offset: number, maxBytes: number, signal: AbortSignal) => Promise<Uint8Array>;
  }) => Promise<void>;
  renderMediaPreview?: (request: {
    key: string;
    data: string;
    mimeType: string;
    title?: string;
    path?: string;
  }) => ReactNode;
  /** A terminal fed by session-bound finite reads and input, never an embedded transport or credentials. */
  renderRunnerTerminal?: (request: {
    key: string;
    read: (
      from: number,
      generation: string | undefined,
      signal: AbortSignal,
    ) => Promise<{
      chunk: string;
      offset: number;
      reset: boolean;
      generation?: string;
      exists: boolean;
      hasMore: boolean;
      ended: boolean;
      incomplete?: boolean;
    }>;
    write: (text: string) => Promise<void>;
  }) => ReactNode;
  /** Host-owned realtime media. Negotiation remains in the caller's authenticated transport. */
  nativeRealtime?: (options: BrowserRealtimeOptions) => {
    start: (signal?: AbortSignal) => Promise<void>;
    close: () => void | Promise<void>;
    setOutputSuppressed?: (suppressed: boolean) => void;
    mute: (muted: boolean) => void;
    interruptSpeech: () => void;
    send: (event: string) => void;
  };
  /** Session-owned PCM hardware. Recording is authorized by an explicit person action, never a panel mount. */
  nativeAudio?: {
    /** Resolves only after pending grants settle and capture hardware is released. Does not close playback. */
    releaseCapture?: () => Promise<void>;
    /** A point-in-time observation, not proof of hardware release. */
    getRecordingDiagnostics?: () => Promise<{
      recording: boolean;
      foregroundServiceActive: boolean;
      microphoneRevoked: boolean;
    }>;
    subscribeInterruptions?: (
      listener: (reason: 'interruption' | 'route-change' | 'track-ended') => void,
    ) => () => void;
    startRecording: (
      handlers: {
        onPcm: (pcm: Uint8Array) => void;
        onEnded: (result: { paths: string[]; durationSeconds: number; sizeMb: number; error?: string }) => void;
      },
      signal?: AbortSignal,
    ) => Promise<{
      stop: () => Promise<{ paths: string[]; durationSeconds: number; sizeMb: number; error?: string }>;
    }>;
    playPcm: (pcm: Uint8Array) => Promise<{
      completion: Promise<'completed' | 'stopped'>;
      stop: () => void;
    }>;
    close: () => Promise<void>;
  };
  /** Appends text to the focused session's current composer draft. Bound, so a component may destructure it. */
  appendComposerDraft: (text: string) => void;
  /** Append safe, localized text once and reveal this session's composer without sending. */
  handoffComposerDraft?: (text: string) => void;
  /**
   * Returns the focused session's draft and empties it, for a surface that sends the text elsewhere.
   * Hand it back with appendComposerDraft when that is cancelled. Absent in hosts without a composer.
   */
  takeComposerDraft?: () => string;
  /** Adds browser-safe structured context as a removable chip without changing the visible draft. */
  attachComposerContext: (item: Session.WebPluginContextItem) => void;
  /** Atomically stages a validated PNG or JPEG capture and its structured context for explicit submission. */
  attachComposerCapture: (capture: Session.ComposerCapture) => void;
  /** Delivers without changing the composer. Resolves on acceptance, not completion. */
  submitCapture?: (capture: Session.ComposerCapture) => Promise<void>;
  /** Actions installed independent plugins offer for this context item, in display order. */
  contextActionsFor: (item: Session.WebPluginContextItem) => readonly Session.ContextAction[];
  /** The same sender palette commands and `start` receive; components act through it. */
  sendSessionFrame: Session.SessionFrameSender;
  /** The component fills of one slot, in slot order; the host resolves them, so this contract holds no state. */
  renderSlot: (slot: string) => ReactNode;
  /** The data fills of one slot, typed by the declaration handle only its owner holds. */
  slotData: <Data>(slot: Session.SlotDeclaration<Data>) => readonly Session.SlotDataFill<Data>[];
  /**
   * Set only for a fill of a wrap region (the host's backdrop, composer and empty-state
   * regions): the region as it would render without this fill. Render it to decorate the
   * template's own part, or leave it out to replace that part. A fill that throws falls back
   * to these children, so a broken customisation never removes the region.
   */
  children?: ReactNode;
  /**
   * The footer statuses the focused session has published, raw, keyed as the
   * publishing extension named them. A package reads its own key: the status
   * line is the only thing some modes report, and a plugin that renders its
   * own surface needs the same facts the host folds into the selection bar.
   */
  statuses: Readonly<Record<string, string>>;
  /** Runtime inventory used by Context section owners to place their own rows. */
  contextInventory?: readonly Session.WebPluginContextInventoryItem[];
  /** Names of modes currently active in the session catalog. */
  activeModes?: readonly string[];
  /** Server-registered mode ids, including inactive modes; undefined until the catalog arrives. */
  registeredModes?: readonly string[];
  /** The target session's baseline context, once the hub has reported the session. */
  sessionContext?: Session.WebPluginSessionContext;
  /** Present only for a `new-session` fill, which then owns the whole new-session dialog. */
  newSession?: Session.WebPluginNewSessionContext;
  /**
   * Opens the org chart of hosts, workspaces and assistants, optionally with one of them selected.
   * Absent when the host has no org chart to open.
   */
  openOrgChart?: (selection?: { profileItem?: string; host?: string; workspace?: string; session?: string }) => void;
  /** Host-owned chart and verified portraits for the current profile page, keyed by host-local session ID. */
  renderOrganizationChart?: (request: { profileItem?: string; sessionIds: readonly string[] }) => ReactNode;
  organizationAvatarUrls?: Readonly<Record<string, string>>;
  /** Profiles used by visible sessions on the page host, grouped by workspace. */
  profileWorkspaces?: readonly { id: string; name: string; profiles: readonly string[] }[];
}

export type DashboardTileSize = 'small' | 'wide' | 'tall' | 'large';

/** Presentation for a body-only `dashboard-tiles` fill. The host draws its frame. */
export interface DashboardTileData {
  /** Home places operational tiles after decisions and before activity history. */
  homeSection?: 'blockers' | 'health';
  version: 1;
  title: string;
  icon?: ActivityGroupContribution['icon'];
  size?: DashboardTileSize;
  /** Web column preference; native keeps the fill's reading order. */
  column?: 'main' | 'side';
  open?: { kind: 'page' | 'settings'; id: string };
  /** Global fills default to Home only; workspace fills belong to their workspace. */
  surfaces?: Array<'home' | 'workspace'>;
  /** Native Home may combine one person's computers, just as legacy Home cards do. */
  combinesComputers?: boolean;
  /**
   * `global` when the tile's data does not depend on the host (it reads a shared backend), so every
   * host returns the same thing. Multi-host Home then renders it once per person, from one connected
   * host, and passes only that host so the tile calls its API once. Defaults to `host`.
   */
  dataScope?: 'host' | 'global';
}
/** Reactive session activity owned by a plugin's session-scoped store. */
export interface ActivityGroupActiveSource {
  subscribe(listener: () => void): () => void;
  isActive(sessionId: string | null): boolean;
}
/**
 * An activity-dock group, declared as data. The host renders its frame when the
 * session publishes a footer or widget signal, or whenever the contribution
 * owns an active source. The latter keeps an idle group's launcher available.
 * The body is the status content as a one-line summary unless some plugin fills
 * the group's slot, `activity.<name>`, with a section of the same name.
 */
export interface ActivityGroupContribution {
  /** Presentation only. Native authority is enforced by the server. */
  desktopOnly?: boolean;
  name: string;
  /** Optional heading visual. The host draws a generic mark when it is absent. */
  icon?: ComponentType<{ 'aria-hidden'?: boolean; className?: string }>;
  /** Display-only heading; callbacks receive the host's locale-reactive translator. `name` stays the identity. */
  label?: string | ((t: (key: string, fallback: string) => string) => string);
  /** Leader Space key path, as the TUI documents it. */
  keys: string;
  /** Footer status key whose presence shows the group and content fills its summary. */
  statusKey?: string;
  /** Widget keys any of which shows the group without a summary. */
  widgetKeys?: string[];
  /**
   * Widget keys that mean this session has active background work.
   *
   * Defaults to every widget key. Ignored when activeSource is present.
   */
  activeWidgetKeys?: string[];
  /** Session-scoped activity state. Its presence also keeps the group visible while idle. */
  activeSource?: ActivityGroupActiveSource;
  attentionCountSource?: ActivityAttentionCountSource;
  /**
   * Fetches this group's state now, for example when the Activity sheet opens or a notification
   * about it is tapped while its store is still empty. Coalesced by the owner; rejects only on transport failure.
   */
  refresh?: (sessionId: string) => Promise<void>;
  /** Show this group only while the session mode is active. */
  requiredMode?: string;
  /** Card visibility only. Explicit navigation may still open the group's tab. */
  visibility?: {
    subscribe(listener: () => void): () => void;
    isVisible(sessionId: string | null): boolean;
  };
  /** Whether a non-empty signal represents background work. Defaults to true. */
  marksBackgroundWork?: boolean;
  /** False marks a decision group: its body never folds and takes the card's full width. Defaults to true. */
  collapsible?: boolean;
  /** Called on each heading click. Without a factory the heading is a plain label. */
  transientTab?: () => TransientTab;
  /** Validate the prior module's snapshot before restoring a tab. */
  restoreTransientTab?: (state: unknown) => TransientTab;
  /** Notification `ref.kind` values routed to this group's transient tab when a notice is tapped. */
  noticeRefKinds?: readonly string[];
  /** Resolve an authorized in-app destination, separately from module replacement. */
  resolveTransientTab?: (
    request: SessionTransientTabRequest,
    context: TransientTabResolveContext,
  ) => Promise<TransientTabResolveResult>;
  /**
   * Drop the group entirely while its status key is present but empty, rather
   * than showing a header over "idle".
   *
   * A session publishes a status key once and clears it by publishing nothing,
   * which reaches the page as an empty string, so a group that has reported at
   * all can never stop reporting. For a group whose whole content is the thing
   * the session is doing (a goal, a recording, the files it changed), the
   * header alone is a row that says nothing, and a dock of those buries the
   * groups that do. A group that is also a way in, with a launcher or a tab,
   * leaves this off: its frame is worth keeping when it is idle.
   */
  hideWhenEmpty?: boolean;
  /** Keeps the group visible below the dock's scrolling ordinary groups. */
  placement?: 'bottom';
  /**
   * Sort position in the dock; lower first, name breaks ties. Leave unset for the
   * default low priority (1000). Set it only for a card that must lead, such as
   * Approval (5) and Tasks (10).
   */
  order?: number;
}
