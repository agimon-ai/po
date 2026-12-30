import { defineServiceContract } from './serverScope';

/** A proposal only. The host resolves the target and freezes the approval context. */
export interface LiveActivationProposal {
  readonly target: { scope: 'window'; windowId: string } | { scope: 'display'; displayId: number };
  readonly durationMinutes: 5 | 15 | 30;
  readonly reason: string;
  readonly capabilities: { vision: boolean; control: boolean; hybridInput: boolean };
  readonly retention: 'ephemeral' | 'record';
}

export interface LiveBrowserWindowBounds {
  left: number;
  top: number;
  width: number;
  height: number;
  pid: number;
  tabId: number;
  chromeWindowId: number;
}

export interface LiveDesktopEpoch {
  readonly grantId: string;
  readonly epoch: number;
}

export type LiveDesktopStatus =
  | { phase: 'unavailable' | 'inactive' | 'awaiting_confirmation' | 'activating' | 'stopping' | 'failed' }
  | (LiveDesktopEpoch & { phase: 'active' | 'paused_takeover' | 'paused_approval' | 'sealed' | 'resyncing' });

/** A host-derived route snapshot. This is not a grant and must never be supplied by a client. */
export interface LiveActivationContext {
  readonly provider: string;
  readonly model: string;
  readonly billingSource: string;
  readonly sessionIncarnation: string;
  readonly activationId: string;
  readonly mediaLeaseId: string;
  readonly connectionId: string;
  readonly routeGeneration: number;
  readonly mediaGeneration: number;
}

export interface LiveActivationContextService {
  read(): LiveActivationContext | undefined;
  subscribe(listener: () => void): () => void;
  /** Trusted session policy. A missing observer must block dispatch. */
  settle?(
    lease: LiveDesktopEpoch & { requestId: string; readonly targetRole?: string; readonly targetLabel?: string },
    action: unknown,
    signal: AbortSignal,
    dispatch: (executionFence: Record<string, unknown>) => Promise<void>,
  ): Promise<'executed' | 'cancelled' | 'uncertain'>;
}

export const LIVE_ACTIVATION_CONTEXT_CONTRACT = defineServiceContract<LiveActivationContextService>()(
  'po/live-activation-context',
  {
    scope: 'session',
    description: 'Read the local Live voice route and billing identity for Desktop consent and revocation.',
  },
);
export interface LiveDesktopGrantContext extends LiveActivationContext {
  readonly capabilities: Readonly<LiveActivationProposal['capabilities']>;
  readonly retention: LiveActivationProposal['retention'];
  readonly signal: AbortSignal;
  resolveBillingSource?(provider: string, model: string): string | undefined;
  verifyWindow(bounds: LiveBrowserWindowBounds): Promise<number | undefined>;
}

/** Borrowed screen data. The broker clears the result on epoch or grant loss. */
export interface LiveScreen {
  revision: string;
  observedAt: number;
  focusedRef?: string;
  truncated: boolean;
  screenshot?: { mimeType: 'image/jpeg'; data: string };
  controls: Array<{
    ref: string;
    fingerprint: string;
    role: string;
    label?: string;
    value?: string;
    focused: boolean;
    enabled: boolean;
    state?: number;
    selected?: number;
    expanded?: number;
    actions: string[];
    bounds?: { x: number; y: number; width: number; height: number };
  }>;
}

/** Session proposals never grant control, resume a lease or change owner settings. */
export interface LiveComputerUseService {
  currentGrant?(): { activationAttemptId: string; grantId?: string } | undefined;
  stopGrant?(target: { activationAttemptId: string; grantId?: string }): Promise<boolean>;
  verifyRevoked?(target: { activationAttemptId: string; grantId?: string }): Promise<boolean>;
  context?(lease: LiveDesktopEpoch): LiveDesktopGrantContext | undefined;
  status(): Promise<LiveDesktopStatus>;
  requestActivation(proposal: LiveActivationProposal, signal: AbortSignal): Promise<{ approvalId: string }>;
  readScreen(
    lease: LiveDesktopEpoch,
    options: { includeScreenshot?: boolean },
    signal: AbortSignal,
  ): Promise<LiveScreen>;
  subscribeFrames(listener: (frame: LiveDesktopEpoch & { bytes: Uint8Array }) => void): Promise<() => void>;
  registerSealParticipant(seal: (lease: LiveDesktopEpoch) => Promise<LiveDesktopEpoch>): Promise<() => void>;
  annotate(lease: LiveDesktopEpoch, annotation: unknown, signal: AbortSignal): Promise<void>;
  /** Untrusted input. The session broker validates and authorizes each action before dispatch. */
  proposeAct(
    lease: LiveDesktopEpoch & { requestId: string; liveFenceId?: string },
    action: unknown,
    signal: AbortSignal,
  ): Promise<
    | { outcome: 'blocked'; settlement: 'refused' | 'timeout' | 'uncertain' | 'cancelled'; reason: string }
    | { outcome: 'pending'; approvalId: string }
    /** `before` is the screen the broker read just before a step that needed no approval. Borrowed, like readScreen. */
    | { outcome: 'executed'; before?: LiveScreen }
  >;
  pause(lease: LiveDesktopEpoch): Promise<void>;
  seal(lease: LiveDesktopEpoch): Promise<void>;
  stop(): Promise<void>;
}

export interface LiveBrowseService<Run, Session> {
  bind(run: Run): Session;
  resolveAccess(callName: string): { effect: 'read' | 'write' };
  /** Return metadata only after verifying page ownership and the active tab's OS window. */
  inspectOwnedPageMeta(
    run: Run,
    pageId: string,
  ): Promise<{ pageId: string; active: true; windowId: number; recording: boolean; writeQualified?: true } | undefined>;
}

export const LIVE_COMPUTER_USE_CONTRACT = defineServiceContract<LiveComputerUseService>()('po/live-computer-use', {
  scope: 'session',
  description:
    'Check Live Desktop status, read the screen on request and propose computer actions under a session approval.',
});

export interface ComputerControlStatus {
  readonly phase: 'unavailable' | 'off' | 'asking' | 'on';
  /** Access includes pressing and typing. */
  readonly control: boolean;
  /** Access includes the sound other apps play. */
  readonly hears?: boolean;
}

/** Normalize native control metadata for comparisons, never for dispatch. */
export function desktopControlState(node: ComputerControlScreen['elements'][number]) {
  return {
    path: node.ref.split('@')[0]!,
    role: node.role,
    label: node.secure ? undefined : node.label,
    value: node.secure ? undefined : node.value,
    enabled: node.enabled,
    focused: node.focused,
    fullscreen: node.fullscreen,
    front: node.front,
    expanded: node.expanded,
    selected: node.selected,
    checked: node.checked,
    secure: node.secure,
    actions: node.actions?.toSorted(),
    nativeActions: node.nativeActions?.toSorted(),
  };
}
export interface ComputerControlScreen {
  /** The apps that are open, by name, also when their windows are not listed. `launch` brings one forward. */
  readonly openApps?: readonly string[];
  readonly runId?: string;
  readonly targetGeneration?: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly snapshotId: string;
  readonly truncated?: boolean;
  readonly elements: readonly {
    readonly ref: string;
    readonly role?: string;
    readonly label?: string;
    readonly value?: string;
    readonly enabled?: boolean;
    readonly secure?: boolean;
    /** True only when the desktop observed this exact input as the focused element. */
    readonly focused?: boolean;
    readonly fullscreen?: boolean;
    /** On a window: true only for the one that receives the keyboard. */
    readonly front?: boolean;
    /** The state a control is in now. Absent when the app reports none, which is not the same as false. */
    readonly expanded?: boolean;
    readonly selected?: boolean;
    readonly checked?: boolean;
    readonly nativeActions?: readonly string[];
    /** Native capabilities. key_press requires a focused, enabled, nonsecure text input. */
    readonly actions?: readonly string[];
  }[];
}

export interface ComputerControlResult {
  readonly text: string;
  readonly screen?: ComputerControlScreen;
  readonly image?: { readonly data: string; readonly mimeType: string };
  /** What other apps played since the last look, as a base64 WAV file. Never saved or shown to the session's model. */
  readonly sound?: string;
  /** Why the sound is missing. */
  readonly soundFailed?: string;
  readonly failed?: true;
}

/** One optimistic decision. Reads never acquire authority or cancel a mutation already sent. */
export interface ComputerControlReview {
  /** Advisory AX samples during planning. Not retained as action authority. No audio or pictures. */
  onSample?(observe: (screen: ComputerControlScreen) => void): () => void;
  /** Recheck a terminal answer against its source (default: the original observation). */
  current(sample?: ComputerControlScreen): Promise<boolean>;
  /** Bind extra reads to the original observation or a sample issued by this review.
   * Without a ref list, the entire observed answer must still hold. Samples never grant action authority. */
  commitCandidate?(
    action: Readonly<Record<string, unknown>>,
    evidence: {
      readonly screen?: ComputerControlScreen;
      readonly refs?: readonly string[];
      /** Host-private identity and final authority fences. Never forward to the desktop. */
      readonly operationId?: string;
      readonly reserve?: () => boolean;
      readonly dispatch?: () => boolean;
    },
  ): ReturnType<ComputerControlReview['commit']>;
  /** Revalidate and dispatch at most once for a particular proposal. */
  commit(action: Readonly<Record<string, unknown>>): Promise<
    ComputerControlResult & {
      /** A change is a warning to reobserve, not a refusal or permission to repeat a write. */
      disposition?: 'changed' | 'satisfied' | 'invalid' | 'duplicate' | 'unknown';
      /** An intervening edit is not permission to overwrite the newly observed value. */
      preserveEdits?: true;
    }
  >;
  /** Drain an outstanding native read before starting the next round. */
  close(): Promise<void>;
}

/** Something found on the screen. */
export interface ComputerNote {
  readonly name: string;
  readonly value?: string;
  readonly page?: string;
  /** Seen in the picture only. The list did not show the name and the value together. */
  readonly unconfirmed?: true;
}

/** One step of a plan. It names a result, never a button, so Fast can act on it without asking back. */
export interface ComputerPlanStep {
  /** The result to bring about. */
  readonly do: string;
  /** What the screen shows, or what was said, once it is done. */
  readonly done: string;
  /** Who does it. fast uses the screen, voice says it, main and person decide something. */
  readonly owner: 'fast' | 'voice' | 'main' | 'person';
}

export interface ComputerDirection {
  readonly direction: string;
  /** Which agent gives it, as the host saw it. Never the person. */
  readonly from: string;
  /** The marker this rests on. It is refused when the person has spoken since then. */
  readonly marker?: number;
  /** A separate, explicitly answered blocker. Newer progress does not resolve it. */
  readonly issue?: number;
  /** The whole route from here to the end, in order. It takes the place of the plan that Fast made for itself. */
  readonly steps?: readonly ComputerPlanStep[];
}

export interface ComputerSteerReceipt {
  readonly accepted: boolean;
  readonly reason?: string;
}

/** One action, with what was noted about the state just before it. What it led to is the state of the next step. */
export interface ComputerStep {
  readonly step: number;
  readonly window?: string;
  readonly action: string;
  readonly note?: string;
}

/** A point in the work that an agent can check in the background and steer from. Only blocked waits for an answer. */
export interface ComputerMarker {
  readonly id: number;
  readonly step: number;
  /** heard: the person spoke or typed. This is a steering fence, not a Main wake. */
  readonly reason: 'heard' | 'progress' | 'blocked' | 'waiting' | 'stuck' | 'question';
  readonly note?: string;
}

/** What happened on the screen so far. Reports, not proof. */
export interface ComputerProgress {
  readonly state: 'working' | 'paused' | 'waiting' | 'stopped' | 'off';
  readonly directions: readonly { readonly from: string; readonly text: string }[];
  readonly steps: readonly ComputerStep[];
  readonly notes: readonly ComputerNote[];
  /** The newest one. */
  readonly marker?: ComputerMarker;
  /** The unresolved blocked or stuck marker, even after newer progress. Its note is untrusted data. */
  readonly issue?: ComputerMarker;
  readonly said?: string;
  /** What was listed at the last look, when it was asked for. */
  readonly screen?: { readonly secondsAgo: number; readonly text: string };
}

/** The one model that uses the screen while it is on. It works continuously, and agents steer it as the person does.
 * The person's words always win. */
export interface ComputerDelegate {
  steer(input: ComputerDirection): ComputerSteerReceipt;
  /** Holds the work while the main agent plans. The voice hears of it, and the main agent is reminded to resume. */
  pause?(input: { readonly marker: number; readonly reason: string }): ComputerSteerReceipt;
  /** Ends that pause. A direction is the plan to go on with. */
  resume?(input: {
    readonly marker: number;
    /** The open issue this answers, when there is one. */
    readonly issue?: number;
    readonly direction?: string;
    readonly steps?: readonly ComputerPlanStep[];
  }): ComputerSteerReceipt;
  /** Only Main can settle a parked task. A progress read is not a decision. */
  decide?(input: {
    readonly marker: number;
    /** Explicitly address a separate, still open blocker from this review. */
    readonly issue?: number;
    readonly outcome: 'complete' | 'blocked' | 'ask';
    readonly evidence: string;
  }): ComputerSteerReceipt;
  /** With waitMs, returns early when it stops working, takes a note or sets a marker. */
  progress(
    options: { readonly waitMs: number; readonly screen?: boolean },
    signal: AbortSignal,
  ): Promise<ComputerProgress>;
}

/** Identity only: the service checks the actual handle against its private registry. */
export interface RecordingBinding {
  readonly id: string;
}
export interface RecordingOffer {
  readonly binding: RecordingBinding;
}
export type RecordingState =
  | { readonly state: 'off' }
  | { readonly state: 'pending' }
  | { readonly state: 'active' }
  | { readonly state: 'denied' }
  | { readonly state: 'ended' }
  | { readonly state: 'target-changed' }
  | { readonly state: 'error' }
  | { readonly state: 'saved'; readonly artifact: string };
export interface RecordingReceipt {
  readonly transactionId: string;
  readonly status: RecordingState;
}
/** Current target only. Request is not consent. Observe changes through control.subscribe. */
export interface ComputerRecordingCapability {
  /** Status for this delegate and target, including upgrades requested by Main. Not authority. */
  readonly current?: () => RecordingState;
  /** Observe only Main's approved upgrade of this exact grant. No grant IDs or permission to record. */
  readonly followUpgrade?: () => (() => RecordingState) | undefined;
  eligibility(): RecordingOffer | undefined;
  request(binding: RecordingBinding, signal: AbortSignal): Promise<RecordingReceipt>;
  status(binding: RecordingBinding): RecordingState;
}

/** The session's ordinary computer access, for another package's own model. It adds no access of its own. */
export interface ComputerControlService {
  readonly recording?: ComputerRecordingCapability;
  status(): ComputerControlStatus;
  subscribe(listener: () => void): () => void;
  /** Only the authenticated owner's interactive Live switch may grant this fixed access. */
  grantFast(
    channel: 'web' | 'phone',
    signal: AbortSignal,
  ): Promise<{
    readonly requestId: string;
    revoke(): Promise<void>;
  }>;
  /** With hear: true the Mac listens from now on and the result carries the new sound. hear: false ends that. */
  observe(query: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ComputerControlResult>;
  act(action: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ComputerControlResult>;
  /** Bound to the exact observation returned by this service and to one planning revision. */
  review?(
    screen: ComputerControlScreen,
    intent: AbortSignal,
    lifetime: AbortSignal,
    /** During planning only. A supplied screen is a new, single-use observation under the same grant. */
    onChange?: (reason: 'context' | 'edit', screen?: ComputerControlScreen) => void,
    /** Reserve a unit before every additional observation, including permit-time validation. */
    reserveRead?: () => boolean,
  ): ComputerControlReview;
  stop(): Promise<void>;
  /** The session's own computer tools give way to asking this delegate until the returned function is called. */
  reserve?(delegate: ComputerDelegate): () => void;
}

export const COMPUTER_CONTROL_CONTRACT = defineServiceContract<ComputerControlService>()('po/computer-control', {
  scope: 'session',
  description: 'See and control the computer under the access the person approved for this session.',
});

export const LIVE_BROWSE_CONTRACT = defineServiceContract<LiveBrowseService<unknown, unknown>>()('po/browse', {
  scope: 'session',
  description: 'Bind the session browser and verify owned page metadata for Live Desktop.',
});

export const DESKTOP_KEYS = ['Enter', 'Tab', 'Escape'] as const;

/** The optional text is an assertion about the current input, not a replacement. */
export function validKeyPress(action: Record<string, unknown>): boolean {
  return (
    action.kind === 'key_press' &&
    DESKTOP_KEYS.some((key) => key === action.key) &&
    (!('text' in action) || (typeof action.text === 'string' && action.text.length < 2048)) &&
    Object.keys(action).every((key) => ['kind', 'key', 'snapshotId', 'elementRef', 'text'].includes(key))
  );
}

/** Retain only the single-use target, not the entire observation. */
export function desktopKeyTarget(
  screen: ComputerControlScreen,
): { snapshotId: string; elementRef: string; text?: string } | undefined {
  if (typeof screen?.snapshotId !== 'string' || !screen.snapshotId || !Array.isArray(screen.elements)) return;
  const focused = screen.elements.filter((node) => node?.focused === true);
  const field = focused[0];
  if (
    focused.length !== 1 ||
    typeof field?.ref !== 'string' ||
    !field.ref ||
    screen.elements.filter((node) => node?.ref === field.ref).length !== 1 ||
    (field.role !== 'AXTextField' && field.role !== 'AXTextArea') ||
    field.enabled !== true ||
    field.secure !== false ||
    !Array.isArray(field.actions) ||
    !field.actions.includes('key_press')
  )
    return;
  // AX observations may contain only a prefix at the native length limit.
  return {
    snapshotId: screen.snapshotId,
    elementRef: field.ref,
    ...(typeof field.value === 'string' && field.value.length < 2048 ? { text: field.value } : {}),
  };
}

/** What a key can still be sent for: one observation, and its focused input when there was one. */
export const desktopKeyView = (screen: ComputerControlScreen) =>
  typeof screen?.snapshotId === 'string' && screen.snapshotId
    ? { snapshotId: screen.snapshotId, target: desktopKeyTarget(screen) }
    : undefined;

/** Why this key is not passed on to the Mac. An input without the keyboard is passed on: the Mac sends a key only to the
 * focused input of the same observation, and it alone can say what is in the way now. */
export function desktopKeyRefusal(
  view: ReturnType<typeof desktopKeyView>,
  action: Record<string, unknown>,
): string | undefined {
  if (!validKeyPress(action)) return 'Not sent: that is not a valid key press.';
  if (!view || view.snapshotId !== action.snapshotId)
    return 'Not sent: the screen was not read since the last action. Read it again first.';
  const { target } = view;
  if (target?.elementRef === action.elementRef && !matchesDesktopKey(target, action))
    return 'Not sent: the field does not hold the expected text.';
  return undefined;
}

export function matchesDesktopKey(
  target: ReturnType<typeof desktopKeyTarget>,
  action: Record<string, unknown>,
): boolean {
  return (
    !!target &&
    validKeyPress(action) &&
    target.snapshotId === action.snapshotId &&
    target.elementRef === action.elementRef &&
    (action.text === undefined || target.text === action.text)
  );
}
