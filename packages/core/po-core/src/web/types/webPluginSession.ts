import type { ComponentType, ReactNode } from 'react';

import type { SettingsPanelProps } from './webPluginSettings';

export type ChildConversationTone = 'neutral' | 'running' | 'ok' | 'warn' | 'error';
export type ToolInteractionMode = 'session' | 'inspect';
export type SessionAuthorization = 'interactive' | 'read-only' | 'cached-authorized' | 'denied' | 'unknown';

export interface SessionLiveStatus {
  readonly connection: 'connected' | 'reconnecting' | 'offline' | 'unknown';
  readonly freshness: 'live' | 'stale' | 'unknown';
  readonly authorization: SessionAuthorization;
  readonly authGeneration: string;
}

export function isReadAuthorized(status: SessionLiveStatus | undefined): boolean {
  return (
    status?.authorization === 'interactive' ||
    status?.authorization === 'read-only' ||
    status?.authorization === 'cached-authorized'
  );
}

export type ChildGuidanceSendOutcome =
  | { status: 'delivered'; notice?: string }
  | { status: 'resumed-on-legacy-server'; notice: string }
  | { status: 'unconfirmed'; notice: string }
  | { status: 'rejected'; error: string; code?: string; retryable?: boolean }
  | {
      status: 'conflict';
      error: string;
      code: 'generation_changed' | 'step_changed' | 'not_agent_step' | 'not_owner_session';
      requiresRefresh: true;
    }
  | { status: 'unavailable'; reason: string };

export type ChildStopOutcome =
  | { status: 'submitted'; requestId?: string }
  | { status: 'refused'; error: string; code?: string }
  | { status: 'uncertain'; notice: string }
  | { status: 'observedTerminal' };

export interface ChildConversationAction {
  id: string;
  label: string;
  tone?: 'neutral' | 'danger';
  confirm?: { title: string; description: string; confirmLabel: string; cancelLabel?: string };
  disabled?: boolean;
  onPress: () => void | Promise<void>;
}

export interface ChildConversationSpec {
  source: { kind: 'thread'; threadId: string } | { kind: 'session'; sessionId: string };
  identity: { name: string; detail?: string; shortId: string; role?: string; phase?: string; avatarSeed?: string };
  status?: { tone: ChildConversationTone; label: string; live?: boolean; startedAt?: number; endedAt?: number };
  back?: { label: string; onPress: () => void };
  primaryAction?: { label: string; onPress: () => void };
  notice?: { tone: 'neutral' | 'warning' | 'error'; text: string; action?: { label: string; onPress: () => void } };
  menu?: readonly ChildConversationAction[];
  details?: ReactNode;
  steer?: {
    draftTarget: { kind: 'team-run' | 'yaml-step'; hostId: string; key: string };
    placeholder: string;
    hint?: string;
    disabledReason?: string;
    send: (text: string) => Promise<ChildGuidanceSendOutcome>;
    onRefreshConflict?: () => void | Promise<void>;
  };
  readOnly?: { reason: string; action?: { label: string; onPress: () => void } };
  footer?: ReactNode;
}

export interface TranscriptCapabilityPolicy {
  mode: 'session' | 'child-inspect' | 'child-guidance';
  toolInteraction: ToolInteractionMode;
  allowCopy: boolean; // true ONLY when isReadAuthorized(sourceLiveStatus)
  allowQuote: boolean;
  allowRewind: boolean;
  allowPluginMessageActions: boolean;
  allowLiveFeedbackBinding: boolean;
  allowSessionRecovery: boolean;
}

/** Display labels only. Keep the original, host-qualified IDs for routing and authorization. */
export function formatCollisionAwareShortIds(ids: readonly string[]): ReadonlyMap<string, string> {
  const entries = [...new Set(ids)]
    .map((id) => {
      const local = id.slice(id.indexOf('/') + 1);
      return { id, text: local.replace(/^(?:(?:run|step|agent|dyn|wf)-)+/u, '') || local };
    })
    .sort((a, b) => (a.text === b.text ? (a.id < b.id ? -1 : 1) : a.text < b.text ? -1 : 1));
  const labels = new Map<string, string>();
  // Only adjacent sorted strings can share the longest prefix. Equal local IDs
  // across hosts or kinds get stable ordinals without exposing host IDs.
  let ordinal = 1;
  for (const [i, { id, text }] of entries.entries()) {
    const prev = entries[i - 1]?.text;
    const next = entries[i + 1]?.text;
    ordinal = prev === text ? ordinal + 1 : 1;
    let length = 4;
    for (const other of [prev, next]) {
      if (other === undefined) continue;
      let j = 0;
      while (j < text.length && text[j] === other[j]) j++;
      length = Math.max(length, j + 1);
    }
    const suffix = prev === text || next === text ? '·' + ordinal : '';
    labels.set(id, '#' + text.slice(0, length) + suffix);
  }
  return labels;
}

/** Sends one command frame to a session's agent on the page's hub socket. */
export type SessionFrameSender = (sessionId: string, frame: Record<string, unknown>) => void;
/**
 * A slot a plugin opens inside its own UI for independent plugins to fill.
 * The name is namespaced by its owner, '<pluginId>.<name>', so no two plugins
 * open the same slot. A slot with a parse gate takes data fills, declared as
 * data the owner renders; one without takes component fills the owner places
 * with renderSlot. Either side may be absent: the owner renders with zero
 * fills, and a fill into a slot no installed plugin declares is an install
 * diagnostic, never a failure.
 */
export interface SlotDeclaration<Data = unknown> {
  slot: string;
  /** What a plugin can place here. */
  description?: string;
  /** Explicit containing slot. Dotted names never imply hierarchy. */
  parent?: string;
  /** The gate for data fills, run once at install; null rejects the fill with a diagnostic. */
  parse?(input: unknown): Data | null;
}
/** A data fill as its owner reads it back, already through the parse gate. */
export interface SlotDataFill<Data = unknown> {
  pluginId: string;
  id: string;
  order: number;
  data: Data;
}

/** One `@` suggestion a file link source offers. */
export interface FileLinkMention {
  /** The reference the message carries after `@`, one the source's `resolve` claims. */
  path: string;
  /** A short note beside it, such as where the file lives. */
  detail?: string;
}
/**
 * How a thread is drawn where it is not the whole surface: a card body wants
 * the last few entries at card scale, not a full transcript with its own
 * paging. Omitting both draws the thread exactly as the conversation does.
 */
export interface ThreadViewOptions {
  /** Draw only the newest entries, at most this many. */
  limit?: number;
  /** Card scale: tighter spacing, no history paging, no jump control. */
  compact?: boolean;
}

/** Structured, browser-safe context one plugin may hand to the composer or another plugin. */
export interface WebPluginContextItem {
  /** Shared semantic kind, such as `work-item`; consumers opt into the kinds they understand. */
  kind: string;
  /** Stable source namespace, such as `agiflow`. */
  source: string;
  /** Stable identity inside the source namespace. */
  id: string;
  /** Compact human label shown on a composer chip. */
  label: string;
  /** Concise model-facing context carried by the chip and handed to context actions. */
  content: string;
  /** Optional browser-only structured payload for the source plugin. It is not added to the model prompt. */
  metadata?: string;
  /** Optional browser-safe destination for actions that need the source record. */
  url?: string;
}

/** An atomic screenshot-and-context handoff from a plugin to the host composer. */
export interface ComposerCapture {
  /** Unprefixed base64 bytes. The host accepts PNG and JPEG only. */
  data: string;
  mimeType: 'image/png' | 'image/jpeg';
  /** The model-facing context attached beside the screenshot. */
  context: WebPluginContextItem;
}

export interface CaptureStatusEvent {
  sessionId: string;
  captureId: string;
  /** `untracked`: sent and accepted, but this page can no longer see how it ends. */
  status: 'queued' | 'working' | 'completed' | 'error' | 'untracked';
  error?: string;
}

/** Capture local state before Send. The returned callback runs only after admission. */
export type BeforeComposerSubmit = (input: {
  sessionId: string;
  clientRequestId: string;
  actorId: string;
  submissionKind: NonNullable<ComposerSubmission['submissionKind']>;
}) => (() => void) | void;

/** One accepted composer delivery, published before its browser draft is cleared. */
export interface ComposerSubmission {
  clientRequestId?: string;
  receiptId?: string;
  submissionKind?: 'ordinary_submit' | 'command' | 'room_arbitration' | 'explicit_queue' | 'outbox';
  sessionId: string;
  message: string;
  delivery: 'submit' | 'queue';
  submittedAt: number;
  contextItems: readonly WebPluginContextItem[];
}
/** One installed action another plugin may offer for a compatible context item. */
export interface ContextAction {
  /** Namespaced at install as `<pluginId>.<id>`. */
  id: string;
  label: string;
  detail?: string;
  run(): void;
}

/** The text-bearing user timeline message handed to a plugin action. */
export interface UserMessageActionRunContext {
  sessionId: string;
  /** Stable identity of the user message inside the session timeline. */
  messageId: string;
  /** The complete plain text carried by the user message. */
  text: string;
}

/** An action a plugin contributes for every text-bearing user timeline message. */
export interface UserMessageActionContribution {
  /** Unique inside this plugin. */
  id: string;
  label: string;
  /** Resolve Po-owned copy at render time; label remains the fallback. */
  translateLabel?: (t: (key: string, fallback: string) => string) => string;
  /** Optional compact visual. The label remains the accessible name and tooltip. */
  icon?: ComponentType<{ 'aria-hidden'?: boolean; className?: string }>;
  /** Lower values appear first, then plugin id and action id. */
  order?: number;
  run(context: UserMessageActionRunContext): void;
}

/** Compact live inventory row exposed to Context slot components. */
export interface WebPluginContextInventoryItem {
  name: string;
  itemKind: 'tool' | 'skill';
  source: 'extension' | 'mcp' | 'plugin' | 'core';
  owner: string;
  tokens: number | null;
  active: boolean;
}

/**
 * The browser's view of a session's baseline context: identities and relations only. Paths stay
 * on the server, where the session API context carries the workspace and checkout roots.
 */
export interface WebPluginSessionContext {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly parentSessionId?: string;
  /** The spawner's label for the session. Opaque: hosts never interpret it. */
  readonly provenance?: string;
}

/**
 * The profile a launcher chooses for a new session. Leaving `profile` out lets the workspace default
 * apply, a name pins that profile, and `null` starts the session with no profile at all.
 */
export interface LaunchSelection {
  readonly profile?: string | null;
}

/** One profile a launcher may offer. It never carries environment, persona text, bindings or secrets. */
export interface LaunchProfileItem {
  readonly name: string;
  readonly identity?: { readonly name?: string; readonly icon?: string };
  /** `files` for a profile file, otherwise the id of the plugin that contributed it. */
  readonly sourceId: string;
}

export interface LaunchProfileCatalog {
  readonly profiles: readonly LaunchProfileItem[];
  /** `unavailable`: a source did not become ready in time or failed. `profiles` lists what did load. */
  readonly readiness: 'ready' | 'unavailable';
}

/**
 * What a `new-session` fill needs to replace the host's new-session dialog for
 * one workspace. The host keeps creating plain sessions itself, so remote
 * callers still pass its passkey gate.
 */
export interface WebPluginNewSessionContext {
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  /** Dismisses the dialog without creating anything. */
  close: () => void;
  /**
   * Creates a session in the workspace root; resolves an error message, or undefined once it is open.
   * `selection` carries the launcher's profile choice and is left out when nothing was chosen.
   */
  createPlain: (name?: string, selection?: LaunchSelection) => Promise<string | undefined>;
  /**
   * Lists the profiles a new session in this workspace can start with. Absent on hosts without a profile
   * list, which then show no picker. It waits for async profile sources, so show a loading state.
   */
  loadProfiles?: (signal?: AbortSignal) => Promise<LaunchProfileCatalog>;
  /** Waits for a session created elsewhere, then opens it; resolves an error message, or undefined. */
  openCreated: (sessionId: string) => Promise<string | undefined>;
  /** Same-origin request through the host's transport, retrying once after a fresh passkey gesture. */
  requestWithStepUp: (input: string, init?: RequestInit) => Promise<Response>;
}

/** Detached media from a session-bound plugin read. Native libraries stay inside the host. */
export interface NativeAuthorSource {
  sessionId: string;
  bytes: Uint8Array;
  mimeType: string;
}

export interface NativeAuthorImage {
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
  width: number;
  height: number;
}

/** Native-only rendering and encoding. The host binds and validates the target session on every call. */
export interface NativeAuthorHost {
  renderPdf(request: {
    key: string;
    source: NativeAuthorSource;
    page?: number;
    signal?: AbortSignal;
    onPageChange?: (value: { page: number; pageCount: number }) => void;
    onError?: (message: string) => void;
  }): ReactNode;
  renderVideo(request: {
    key: string;
    source: NativeAuthorSource;
    seekSeconds?: number;
    signal?: AbortSignal;
    onTimeChange?: (seconds: number) => void;
    onFrame?: (image: NativeAuthorImage & { timeSeconds: number }) => void;
    onError?: (message: string) => void;
  }): ReactNode;
  /** Semantic native HTML, without network resources, script execution or automatic navigation. */
  renderHtml(request: {
    key: string;
    html: string;
    signal?: AbortSignal;
    onError?: (message: string) => void;
  }): ReactNode;
  renderCapture(request: {
    key: string;
    children: ReactNode;
    signal?: AbortSignal;
    onReady: (capture: (() => Promise<NativeAuthorImage>) | undefined) => void;
    onError?: (message: string) => void;
  }): ReactNode;
  cropImage(request: {
    source: NativeAuthorSource;
    rect: { originX: number; originY: number; width: number; height: number };
    format?: 'png' | 'jpeg';
    quality?: number;
    signal?: AbortSignal;
  }): Promise<NativeAuthorImage>;
  /** App-private, host/session-bound JSON. A rejected write keeps the existing stored draft. */
  loadDraft(path: string): Promise<unknown>;
  saveDraft(path: string, value: unknown): Promise<void>;
}

export interface SpaceHandoffRequest {
  readonly hostId?: string;
  readonly spaceId: string;
  readonly path: string;
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly createNew?: boolean;
}

export type SpaceHandoffReasonCode = 'host_unavailable' | 'cross_host' | 'preview_only' | 'author_load_failed';

export interface SpaceHandoffOutcome {
  readonly outcome: 'editor' | 'preview-only' | 'failed';
  readonly sessionId?: string;
  readonly reason?: string;
  readonly reasonCode?: SpaceHandoffReasonCode;
}

export interface SpaceTransportBinding {
  readonly hostId: string;
  readonly hostLabel?: string;
  /** Strictly bound to `hostId`; fails closed with zero network requests if unpaired or unavailable. */
  readonly request: SettingsPanelProps['request'];
}

/** Slot components receive the target session, which may be an unfocused rail card. */
/**
 * A host-owned view into a live story preview. Page answers are untrusted evidence; `capture`
 * returns host-rendered pixels. Every call rejects once the preview changes or unmounts.
 */
export interface StoryPreviewInspectHandle {
  inspect(
    rect: { x: number; y: number; width: number; height: number },
    signal?: AbortSignal,
  ): Promise<{
    view: { scrollX: number; scrollY: number; width: number; height: number };
    element?: { selector: string; tag: string };
    quote?: string;
  }>;
  capture(signal?: AbortSignal): Promise<{ data: string; mimeType: 'image/png' }>;
}
