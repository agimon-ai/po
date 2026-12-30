import type { ComponentType, ReactNode } from 'react';

import type { PoApprovalPrompt } from '../../schemas/approvalPrompt';
import type { PoPendingSessionSetup } from '../../schemas/hubChannel';
import type { LocaleContribution } from '../../schemas/locale';
import type { ModelContextBinding } from './modelContext';
import type { NativeTemplateContribution } from './nativeTemplate';
import type { WebTemplateContribution } from './template';
import type {
  SlotFillContribution,
  TabContribution,
  SurfaceContribution,
  DockFaceContribution,
  PaletteCommandContribution,
  ContextActionContribution,
  LeaderBindingContribution,
} from './webPluginContributions';
import type {
  SessionFrameSender,
  SlotDeclaration,
  CaptureStatusEvent,
  BeforeComposerSubmit,
  ComposerSubmission,
  UserMessageActionContribution,
} from './webPluginSession';
import type {
  RepositorySettingsPanelContribution,
  SettingsSectionContribution,
  OpenSettingsOptions,
  SettingsPanelProps,
  SettingsPanelContribution,
} from './webPluginSettings';
import type { TransientTab, FileLinkSource, WebPluginSlotProps, ActivityGroupContribution } from './webPluginSlotProps';
import type {
  ThemeContribution,
  ModeContribution,
  SelectionAxisContribution,
  SessionChannelContribution,
} from './webPluginStores';

export { formatCollisionAwareShortIds, isReadAuthorized } from './webPluginSession';
export type * from './webPluginSession';
export type {
  PluginRestoreDescriptor,
  SessionTransientTabRequest,
  TransientTabResolveContext,
  TransientTabResolveResult,
  TransientTabRetarget,
} from './webPluginSlotProps';
export type {
  TabHeader,
  TransientTab,
  FileLinkSource,
  WebPluginSlotProps,
  DashboardTileSize,
  DashboardTileData,
  ActivityAttentionCountSource,
  TranscriptEntryBridge,
  ActivityGroupActiveSource,
  ActivityGroupContribution,
} from './webPluginSlotProps';
export type {
  MessageContextCardContribution,
  MessageContextCardInput,
  MessageContextCardRenderProps,
} from './messageContextCard';
export type {
  WebPluginSessionOption,
  SettingsFieldContribution,
  SettingsFieldOption,
  RepositorySettingsRepository,
  RepositorySettingsPanelProps,
  RepositorySettingsPanelContribution,
  SettingsSectionContribution,
  SettingsSectionGroup,
  ProviderSettingsAnchor,
  OpenSettingsOptions,
  SettingsPanelProps,
  SettingsPanelContribution,
} from './webPluginSettings';
export type {
  SlotFillContribution,
  TabContribution,
  SurfaceContribution,
  DockFaceContribution,
  PaletteCommandContext,
  PaletteCommandContribution,
  ContextActionRunContext,
  ContextActionContribution,
  LeaderKeyContribution,
  LeaderBindingBase,
  LeaderBindingContribution,
} from './webPluginContributions';
export type {
  ThemeContribution,
  ModeContribution,
  SelectionAxisContribution,
  HostStore,
  WorkspaceRecords,
  WorkspaceStore,
  SessionChannelContribution,
  SessionRecords,
  SessionStoreChannel,
  SessionStore,
} from './webPluginStores';

/**
 * The client half of the Po web plugin contract.
 *
 * A plugin package exports one `webPlugin: WebPluginDefinition` from its
 * declared client entry. The cockpit's bundler compiles that entry into the
 * host bundle, so a plugin's client code may import only react,
 * @tanstack/store, @tanstack/react-store, this contract,
 * @agimon-ai/po-web-components, @agimon-ai/po-web-security/browser,
 * and the package's own web/ and src/types modules; never another plugin, a
 * node builtin, or a server framework, which the host bundle would swallow.
 * Page-wide state takes the shape
 * defineHostStore gives it; per-session state takes the shape defineSessionStore
 * gives it. Tailwind utility classes must appear as complete literal strings so
 * the host's class scanner can see them.
 *
 * Plugins are independent: none depends on another, any of them may be added
 * or removed at the next sync, and every relation between two plugins (a fill
 * into a slot, a section inside an activity group) resolves by name once every
 * plugin is installed. The manifest's registrationOrder is only a tiebreak,
 * and a collision between two plugins is an install diagnostic, never a
 * failure.
 */
/**
 * A tool result as Pi's tool_execution frames carry it: the content blocks
 * the model sees and the structured `details` the tool attached for its own
 * renderer. Both are wire JSON; the plugin that owns the tool narrows them.
 */
export interface ToolResultView {
  content: unknown[];
  details: unknown;
}
/**
 * Everything a tool's timeline item receives: the actions every plugin
 * component gets, plus the call and its newest result. The component owns
 * the whole item, its frame, header, body, and expand state included; the
 * host only wraps it in the timeline row and catches a throw. Compose it
 * from the shared components package's MessageItem so it looks like every
 * other item, the host's own fallback included.
 */
export interface ToolMessageRenderProps extends WebPluginSlotProps {
  /** Opt-in detail views omit rich outputs already mounted elsewhere. */
  suppressOutputs?: boolean;
  toolCallId: string;
  /** The wire name, as registered with Pi (registerTool's `name`). */
  toolName: string;
  args: Record<string, unknown>;
  /** The session's footer statuses at render time, the same picture `matches` saw. */
  statuses: Readonly<Record<string, string>>;
  /** The newest result: partial while the tool runs, final once it ends; null before any output. */
  result: ToolResultView | null;
  /** The result's text blocks joined, which is what the host's fallback item shows. */
  output: string;
  /** True while the tool still runs, so `result` is a partial one. */
  running: boolean;
  isError: boolean;
  /**
   * Draws another tool's own card for a call made on its behalf, such as a namespace call inside an `exec`
   * script. Returns null when no package owns a card for that tool, so the caller keeps its own row. Absent
   * on a nested card, so nesting stops at one level.
   */
  renderTool?: (call: {
    toolName: string;
    args: Record<string, unknown>;
    result: ToolResultView | null;
    isError: boolean;
  }) => ReactNode;
  /**
   * The rich outputs that tool's own `outputs` collects for the same call, so a view that lifts outputs out of the
   * activity card also lifts those of calls made on this tool's behalf. Empty when no package owns that tool or it
   * collects nothing. Absent on a nested card, like `renderTool`.
   */
  toolOutputs?: (
    call: Parameters<NonNullable<ToolMessageRenderProps['renderTool']>>[0],
  ) => readonly ToolOutputDescriptor[];
  /** One-line activity summaries for a nested call. Absent on the nested call itself. */
  toolActivity?: (call: Parameters<NonNullable<ToolMessageRenderProps['renderTool']>>[0]) => readonly string[];
}
/** The extension UI request a running tool is blocked on, as its prompt sees it. */
export interface ToolPromptDialog {
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  message: string;
  options: readonly string[];
  placeholder: string;
  prefill: string;
  /** Parsed, bounded approval metadata. Never carries operation arguments. */
  approval?: PoApprovalPrompt;
}

/** A dialog-owned composer prompt, independent of any tool card or running-call inference. */
export interface DialogPromptRenderProps extends WebPluginSlotProps {
  dialog: ToolPromptDialog;
  answer: (value: string) => void;
  cancel: () => void;
}

/** Data contributed through the host's dialog-prompt slot, for web or native. */
export interface DialogPromptContribution {
  claims(dialog: ToolPromptDialog): boolean;
  component: ComponentType<DialogPromptRenderProps>;
}

/**
 * Data contributed through the host's session-setup-actions slot, for web or native. The plugin
 * that reserves a pending setup owns its removal URL; the host owns the transport to the computer
 * the session runs on.
 */
export interface SessionSetupActionContribution {
  claims(setup: PoPendingSessionSetup): boolean;
  remove(
    target: { workspaceId: string; sessionId: string; setupId: string },
    request: SettingsPanelProps['request'],
  ): Promise<{ error: string } | undefined>;
}
/**
 * Everything a tool's composer prompt receives: the timeline item's props,
 * plus the request the tool is waiting on and the two ways to settle it.
 *
 * The dialog frame is deliberately thin, because Pi's own is: a select
 * carries a title and a list of labels and nothing else. A prompt that needs
 * more renders it from `args`, which is the whole call the tool was made
 * with, and answers with whatever its session half agreed to read back.
 */
export interface ToolPromptRenderProps extends ToolMessageRenderProps {
  dialog: ToolPromptDialog;
  /** Answers the request and unblocks the tool. Bound, so a prompt may destructure it. */
  answer: (value: string) => void;
  /** The reader declined; the tool sees a cancellation. */
  cancel: () => void;
}
/**
 * A tool's stand-in for the composer input, shown while the tool is running
 * and holding an extension UI request.
 *
 * A question the agent is blocked on belongs where the reader is already
 * looking and typing, not behind a modal covering the conversation they need
 * in order to answer. While a prompt is up the host's own dialog stands down,
 * so exactly one surface owns the request.
 */
export interface ToolPromptContribution {
  /**
   * True when this tool owns the open request. Without it the tool claims any
   * request open while it runs, which is wrong the moment a second extension
   * asks something during the same turn; a request it refuses falls back to
   * the host's dialog.
   */
  claims?(dialog: ToolPromptDialog, args: Record<string, unknown>): boolean;
  component: ComponentType<ToolPromptRenderProps>;
}
/**
 * The timeline item for the tools a package registers, the web half of the
 * TUI's renderCall/renderResult with Pi's renderShell 'self': one `message`
 * component per claimed tool owns the whole item. One tool name belongs to
 * one renderer.
 */
export interface ToolCompletionEvent {
  sessionId: string;
  toolCallId: string;
  args: Record<string, unknown>;
  result: ToolResultView;
}

/** Owner-normalized rich output. Collection is pure; content mounts only in the chosen surface. */
export interface ToolOutputDescriptor {
  id: string;
  title: string;
  content: ReactNode;
}

/** Subscribe once per session and reconsider grouping even after tool execution ends. */
export interface ToolInlineRetentionSource {
  /** Return an opaque request identifier only after verifying the entry receipt. */
  requestId?(
    sessionId: string,
    entry: Parameters<ToolInlineRetentionSource['shouldRetainInline']>[1],
  ): string | undefined;
  subscribe(sessionId: string, listener: () => void): () => void;
  shouldRetainInline(
    sessionId: string,
    entry: { id: string; name: string; toolCallId: string; result: { details: unknown } | null },
  ): boolean;
}

export interface ToolRendererContribution {
  inlineRetentionSource?: ToolInlineRetentionSource;
  /** Tool names as registered with Pi (registerTool's `name`). */
  tools: string[];
  /** Render outside the host's tool gutter when the item is conversational content rather than implementation detail. */
  timelinePresentation?: 'tool' | 'message';
  /**
   * Claims a tool named only at runtime (an MCP server's tools) when no
   * plugin lists the name. The session's footer statuses come along so the
   * plugin can read whatever its session half published, such as the server
   * names; persisted details also identify historical tools after disconnect.
   * The first renderer to match, in install order, wins.
   */
  matches?(toolName: string, statuses: Readonly<Record<string, string>>, details?: unknown): boolean;
  message: ComponentType<ToolMessageRenderProps>;
  /** Optional pure collection for views that place rich outputs outside the activity card. */
  outputs?(props: ToolMessageRenderProps): readonly ToolOutputDescriptor[];
  /** Pure collection of person-facing summaries. Empty keeps the call in compact activity. */
  activity?(props: ToolMessageRenderProps): readonly string[];
  /** A temporary tab to add when a live invocation completes successfully. History and failed calls do not invoke it. */
  completionTab?(event: ToolCompletionEvent): TransientTab | undefined;
  /** Stands in for the composer input while this tool runs and holds a request. */
  prompt?: ToolPromptContribution;
}
/** What a plugin's optional runtime may do through the page's hub socket. */
export interface WebPluginRuntime extends Pick<
  WebPluginSlotProps,
  'nativeAudio' | 'nativeRealtime' | 'runNativeVoice'
> {
  /** Host and device scoped scratch space for unresolved environment switches only. */
  environmentSwitchRecovery?: { read(): string | null; write(value: string): void };
  /** Session-owned web composition. Disposal removes only this registration. */
  registerMcpAppRenderer?(render: NonNullable<WebPluginSlotProps['renderMcpApp']>): () => void;
  /** Identity of the independently owned runtime mount. */
  mount?: WebPluginMount;
  /** Maps a server session id into this runtime's client namespace. */
  qualifySessionId?(sessionId: string): string;
  /** Resolves a client session id for this host, refusing another host's namespace. */
  localSessionId?(sessionId: string): string;
  sendSessionFrame: SessionFrameSender;
  sendHubFrame(frame: Record<string, unknown>): void;
  invokeServerMethod(
    call: {
      mount: { scope: 'host' } | { scope: 'workspace'; workspaceId: string } | { scope: 'session'; sessionId: string };
      service: string;
      method: string;
      input: unknown;
    },
    signal?: AbortSignal,
  ): Promise<unknown>;
  /** A request to this runtime's own computer. The app checks the device when the computer asks for it. */
  requestWithStepUp?(input: string, init?: RequestInit): Promise<Response>;
  /** False on a page with no host-scoped connection, such as a self-hosted Worker's; call session-scoped methods. */
  hostMethods?: false;
  /** A composition refresh keeps the socket and its existing connection leases. */
  onHubConnected(listener: (reason?: 'connection' | 'composition') => void): () => void;
  /** Acquires the browser's WebMCP surface, or the page-lifetime simulator when unavailable. */
  acquireModelContext?(): Promise<ModelContextBinding>;
  /** Live mode facts for browser capabilities whose registration follows agent access. */
  modes?: {
    active(sessionId: string | null): readonly string[];
    subscribe(sessionId: string | null, listener: () => void): () => void;
  };
  /** Observes accepted composer submissions for page-lifetime plugin correlation. */
  onComposerSubmitted?(listener: (submission: ComposerSubmission) => void): () => void;
  /** Current interactive sender, not a credential or an authorization decision. */
  composerActorId?(sessionId: string): string | undefined;
  /** Compare by identity: reauthorization replaces the binding even for the same actor. */
  composerSubmitBinding?(sessionId: string): Readonly<{ actorId: string }> | undefined;
  onBeforeComposerSubmit?(listener: BeforeComposerSubmit): () => void;
  /** Execution events follow accepted submission and use context.id as captureId. */
  onCaptureStatus?(listener: (event: CaptureStatusEvent) => void): () => void;
  /** Host navigation to a session the page lists; an unknown id is left alone. Absent without session navigation. */
  openSession?(sessionId: string): void;
  /** Adds a temporary tab to a listed session without focusing it; an id already open is left alone. Absent without tabs. */
  openSessionTab?(sessionId: string, tab: TransientTab): void;
  /** Closes a temporary tab of a session, running its onClose; an unknown id is left alone. Absent without tabs. */
  closeSessionTab?(sessionId: string, tabId: string): void;
}
/** Transport and destination supplied by the host, shared by status checks and setup. */
export interface OnboardingContext {
  pluginId: string;
  scope: WebPluginMount;
  request: (input: string, init?: RequestInit) => Promise<Response>;
  requestWithStepUp: (input: string, init?: RequestInit) => Promise<Response>;
  /** Whether the host holds a sign-in for this provider id, such as 'openai-codex'. Rejects when it can't tell. */
  isSignedIn: (providerId: string) => Promise<boolean>;
}

export interface OnboardingProps extends OnboardingContext {
  /**
   * Runs the host's own sign-in for one provider (the same flow as Settings > Providers) over the
   * setup frame. Resolves once the person finishes, cancels, or the sign-in fails.
   */
  signIn: (providerId: string) => Promise<'signed-in' | 'cancelled' | 'failed'>;
  /** Optional host navigation to a settings page (such as Providers `#openai-codex`) on the owning host. */
  openSettings?: (section: string, options?: OpenSettingsOptions) => void;
  onComplete: () => void;
  onCancel: () => void;
}

export interface OnboardingContribution {
  id: string;
  /** Bounded and side-effect free. Re-run after completion, never persist a done flag. */
  status: (ctx: OnboardingContext) => Promise<{ state: 'ready' | 'needs-setup' | 'failed'; detail?: string }>;
  activation: 'before-setup' | 'after-setup';
  component: ComponentType<OnboardingProps>;
}

export interface WebPluginDefinition {
  id: string;
  /** Owning package's catalog lookup key, not a plugin-supplied tier. Older entries may omit it. */
  packageName?: string;
  /** Independently installed contributions, using the same ownership levels as server plugins. */
  host?: WebPluginContributions & { provider?: ComponentType<{ children?: ReactNode }> };
  workspace?: WebPluginContributions;
  session?: WebPluginContributions;
  /** Layouts offered by admitted packages; only the selected layout is mounted. */
  templates?: WebTemplateContribution[];
  /** Plugin-owned setup, built separately for each client platform. */
  onboarding?: OnboardingContribution[];
  /** Phone layouts, built from `template/*.native.ts`; only the phone app reads them. */
  nativeTemplates?: NativeTemplateContribution[];
  /**
   * Named colour themes, built from `theme/*.web.ts`. Read only from `host`: a theme belongs
   * to the person, not to one workspace or session, and the build refuses it anywhere else.
   */
  themes?: ThemeContribution[];
  /** Language packs, built from `locale/*.web.ts`. Read only from `host`, like themes. */
  locales?: LocaleContribution[];
  tabs?: TabContribution[];
  /** Optional faces placed after the host-owned Activity and Context faces. */
  dockFaces?: DockFaceContribution[];
  channels?: SessionChannelContribution[];
  selectionAxes?: SelectionAxisContribution[];
  modes?: ModeContribution[];
  activityGroups?: ActivityGroupContribution[];
  overlays?: SurfaceContribution[];
  paletteCommands?: PaletteCommandContribution[];
  /** Actions this plugin offers when another plugin presents compatible structured context. */
  contextActions?: ContextActionContribution[];
  /** Actions this plugin offers on text-bearing user timeline messages. */
  userMessageActions?: UserMessageActionContribution[];
  leaderBindings?: LeaderBindingContribution[];
  railSections?: SurfaceContribution[];
  /** Sections placed before the host's built-in Context composition groups. */
  contextSections?: SurfaceContribution[];
  selectionBarItems?: SurfaceContribution[];
  /** Compact controls placed in the mobile composer's action row, immediately before queue. */
  composerActions?: SurfaceContribution[];
  /**
   * Entries in the composer's '+' popover menu, after the host's own File
   * Upload row.
   *
   * A composer action is a control the reader sees without asking; a menu
   * entry is one they went looking for. A package whose surface is a whole
   * library, not a single toggle, belongs behind the menu, where an entry
   * costs a row rather than a permanent seat in the action row.
   *
   * The menu is transient: an entry's component unmounts every time the
   * popover closes, so it may own the click and nothing else. State that has
   * to outlive the menu, a dialog and its subscriptions included, belongs in
   * a surface the host keeps mounted, such as `overlays`.
   */
  composerMenuItems?: SurfaceContribution[];
  toolRenderers?: ToolRendererContribution[];
  /**
   * A section whose id names an activity group any plugin declares renders
   * inside that group's slot, `activity.<id>`, replacing the session's
   * one-line summary; any other section renders after the groups.
   */
  activitySections?: SurfaceContribution[];
  /**
   * Pages this plugin adds to cockpit settings. The host renders the fields and
   * owns the scope switch, the repository picker, and every write.
   */
  settingsSections?: SettingsSectionContribution[];
  /**
   * Pages this plugin draws itself in cockpit settings, for a page that
   * reports rather than writes. The host owns the menu entry, the route, and
   * the transport; the plugin owns everything inside the page.
   */
  settingsPanels?: SettingsPanelContribution[];
  /**
   * A package-owned management panel inside the host's repository page. The
   * host owns repository identity and passes only repositories it admitted.
   */
  repositorySettingsPanel?: RepositorySettingsPanelContribution;
  /** The slots this plugin opens for others, each named '<this plugin id>.<name>'. */
  slots?: SlotDeclaration[];
  /** This plugin's contributions into slots other plugins (or the host) declare. */
  fills?: SlotFillContribution[];
  /** Makes the paths this plugin tracks clickable where the host renders a message. */
  fileLinks?: FileLinkSource;
  /** Started after the host runtime, for page-lifetime needs such as hub frames; the return value disposes. */
  start?(runtime: WebPluginRuntime): (() => void) | void;
}

export type WebPluginScope = 'host' | 'workspace' | 'session';
export type WebPluginContributions = Omit<WebPluginDefinition, 'id' | 'packageName' | WebPluginScope>;

export type WebPluginMount =
  | { scope: 'host' }
  | { scope: 'workspace'; workspaceId: string }
  | { scope: 'session'; workspaceId: string; sessionId: string };
