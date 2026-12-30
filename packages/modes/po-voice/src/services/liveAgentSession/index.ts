import {
  poClientMetadataFrom,
  PO_CLIENT_METADATA_HEADER,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import type { PoHeadlessClient, PoVoiceAdmissionReceipt, PoVoicePromptRequest } from '@agimon-ai/po-core/headless';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { Context, Effect } from 'effect';

import { voiceBoundaryFailure } from '../../dataTypes/voiceBoundaryFailure';
import { REALTIME_LIMITS } from '../../types/realtime';
import { validDevices, type VoiceOwnershipDevice } from '../../types/voiceOwnership';
import { recordVoiceStage, type AutonomousVoiceTelemetrySink } from '../autonomousVoiceTelemetry';
import type { GlobalLiveAgentEndpoint, LiveAgentResult } from '../globalLiveCompanion/type';
import {
  LIVE_MESSAGE_MAX_BYTES,
  normalizeContextMetadata,
  stripVoiceContext,
  truncateUtf8HeadTail,
  utf8ByteLength,
  type LiveSessionContextMetadata,
} from '../liveSessionContext';
import { stillTag, workTag, type WorkNews } from '../liveTags';
import { defaultVoiceLogger, type VoiceLogger } from '../voiceLogger';
import { VoiceCheckpoint, type VoiceHistory } from './checkpoint';

export const PAIRED_AGENT_BINDING_HEADER = 'x-po-internal-agent-binding';
export const PAIRED_AGENT_RESULTS_WAIT_MS = 5_000;

interface AgentRequest {
  request: Request;
  mediaRegistration?: PoHubMediaRegistration;
}

interface Route {
  activationId: string;
  routeGeneration: number;
  transactionId: string;
  client?: PoClientMetadata;
  mediaRegistration?: PoHubMediaRegistration;
}

export interface LiveAgentCatalog {
  devices?: readonly VoiceOwnershipDevice[];
  revision: string;
  targets: Array<{ sessionId?: string; order: number; label: string }>;
}

/** Quiet context mirror event emitted alongside results without closing any request. */
export interface LiveAgentContextEvent {
  sequence: number;
  kind: 'typed_user_message' | 'tool_milestone';
  eventId: string;
  requestIds: string[];
  runId?: string;
  text: string;
  sourceSessionId: string;
  sessionIncarnation: string;
}

export type LiveAdmission = Omit<PoVoicePromptRequest, 'registration' | 'text' | 'context'> & {
  registration?: PoHubMediaRegistration;
  /** Placement removes the pending entry, but a later Fast handoff still needs the original route. */
  isRouteCurrent?: () => boolean;
};

interface PendingRequest {
  queuedAt: number;
  correlation: ReturnType<typeof crypto.randomUUID>;
  receipt?: PoVoiceAdmissionReceipt;
}

interface Run {
  conversationId?: string;
  source?: 'fast' | 'handoff';
  handoffIds?: string[];
  /** Fast got the same words and answers the person. This run speaks only when it has something to add. */
  beside?: boolean;
  activity?: string;
  startedAt: number;
  diagnosticId: ReturnType<typeof crypto.randomUUID>;
  requestIds: string[];
  route: Route | undefined;
  turnId?: string;
  assistantText?: string;
  status: 'completed' | 'aborted' | 'failed';
  /** The streaming message's visible text already taken into progress. */
  messageText?: string;
  progress: string;
  progressCharacters: number;
  progressCount: number;
  flush?: () => void;
  /** Where Fast is. Missing while Live has lines of its own to say, or waits for the person or the main agent. */
  news?: WorkNews;
  /** The kind of tool it uses now, and the last words it wrote. */
  doing?: string;
  wrote?: string;
}

/** Codex flushes streamed text to the voice model at about this rate. */
const PROGRESS_FLUSH_MS = 200;
/** Per run; after it, the voice model waits for the final reply. */
const MAX_PROGRESS_CHARACTERS = 8_192;
/** Progress waits while this many results are unacknowledged, so the final always has room. */
const MAX_PROGRESS_QUEUE = 32;
/** Quiet context mirror queue cap; drops oldest on overflow so finals are never blocked. */
const MAX_CONTEXT_EVENTS = 32;
/** Bounded dedup sets for startup history and Voice-originated prompts. */
const MAX_SEEN_USER_MESSAGES = 64;
const MAX_VOICE_PROMPTS = 32;
/** Minimum interval between coalesced public tool milestones per route. */
const MILESTONE_COALESCE_MS = 1_500;
/** After this much silence, the person hears where long work stands. Every further report waits twice as long. */
const SILENT_WORK_MS = 15_000;
const MAX_SILENT_DOUBLINGS = 3;
const REPORT_BYTES = 320;
/** Prefix length of `[BACKEND] Pi final response (quoted data): ` in LiveVoiceController. */
const FINAL_RESPONSE_PREFIX_LENGTH = '[BACKEND] Pi final response (quoted data): '.length;

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && /^[\w.:-]+$/u.test(value);
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
/** Visible text only, never thinking or tool calls. */
const visibleText = (content: unknown): string | undefined =>
  Array.isArray(content)
    ? content
        .map((part: unknown) => record(part))
        .filter((part) => part?.type === 'text')
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
    : undefined;
const boundedText = (text: string, bytes: number): string => {
  let result = '';
  for (const character of text) {
    if (new TextEncoder().encode(result + character).byteLength > bytes) break;
    result += character;
  }
  return result;
};
const normalizeForDedup = (text: string): string => text.trim().replace(/\s+/gu, ' ');
const rememberBounded = (set: Set<string>, value: string, max: number): void => {
  if (!value) return;
  if (set.has(value)) {
    set.delete(value);
  } else if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
};
/**
 * Bounds a final reply with UTF-8-safe head+tail truncation so its JSON-serialized form inside
 * LiveVoiceController's quoted-data wrapper always fits within REALTIME_LIMITS.textCharacters.
 * The complete response stays untouched in the session journal.
 */
export function boundFinalAssistantText(text: string): { text: string; truncated: boolean } {
  const maxSerializedLength = REALTIME_LIMITS.textCharacters - FINAL_RESPONSE_PREFIX_LENGTH;
  if (JSON.stringify(text).length <= maxSerializedLength) return { text, truncated: false };
  let budget = Math.min(utf8ByteLength(text), Math.max(0, maxSerializedLength - 2));
  for (let attempt = 0; attempt < 8 && budget > 0; attempt += 1) {
    const bounded = truncateUtf8HeadTail(text, budget);
    if (JSON.stringify(bounded.text).length <= maxSerializedLength) return bounded;
    budget = Math.floor(budget * 0.8);
  }
  return { text: '', truncated: true };
}
/** Maps a public tool name to a short, static semantic milestone without inspecting raw arguments or output. */
export function publicToolMilestone(toolName: string): string | undefined {
  const raw = toolName.trim().toLowerCase();
  if (!raw || raw === 'narrate' || raw.startsWith('voice_')) return undefined;
  const name = raw.replace(/[_.-]+/gu, ' ');
  if (/\b(test|vitest|jest|pytest|mocha)\b/u.test(name) || name.includes('test')) return 'Running tests';
  if (/\b(lint|typecheck|tsc|format|check)\b/u.test(name)) return 'Running checks';
  if (/\b(build|compile|bundle)\b/u.test(name)) return 'Building the project';
  if (/\b(git|diff|commit|branch|status)\b/u.test(name)) return 'Checking repository status';
  if (/\b(read|cat|open|view|inspect|list|ls|find|glob|grep|search)\b/u.test(name)) return 'Checking files';
  if (/\b(edit|write|patch|replace|create|delete|remove|mv|cp)\b/u.test(name)) return 'Updating files';
  if (/\b(bash|shell|exec|command|terminal|run)\b/u.test(name)) return 'Running a command';
  if (/\b(fetch|http|web|browse)\b/u.test(name)) return 'Checking external information';
  return 'Working with tools';
}
const reject = (message: string, status = 409): Response => Response.json({ error: message }, { status });

/** The only native-agent boundary for the host-global live companion. */
/** About how long the voice needs for a line, with a moment to start. The call reports no exact end. */
export function speechMilliseconds(text: string): number {
  return Math.min(20_000, 1_200 + text.trim().split(/\s+/u).length * 380);
}

export class LiveAgentSession implements GlobalLiveAgentEndpoint {
  public readonly sessionIncarnation = crypto.randomUUID();
  public onRouteReset?: () => void;
  public onResult: (() => void) | undefined;
  private route: Route | undefined;
  private selected = false;
  private catalog: LiveAgentCatalog | undefined;
  #publishing?: Route;
  private nativeTransferPermitted = false;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly runs = new Map<string, Run>();
  private readonly events: LiveAgentResult[] = [];
  private nextSequence = 0;
  private readonly contextEvents: LiveAgentContextEvent[] = [];
  private nextContextSequence = 0;
  private readonly seenUserMessages = new Set<string>();
  private readonly voicePromptTexts = new Set<string>();
  private lastMirroredUserMessage: string | undefined;
  private lastMilestoneLabel: string | undefined;
  private lastMilestoneAt = 0;
  private pendingMilestone: { label: string; runId?: string; requestIds: string[] } | undefined;
  private cancelMilestoneTimer: (() => void) | undefined;
  /** When the call last had words, from the person or for the person. */
  #wordsAt = 0;
  #reports = 0;
  #lastReport = '';
  #cancelReport?: () => void;
  private closed = false;
  #pairedBinding: string | null = null;
  #detachGrant?: () => void;

  #bindGrant(request?: Request) {
    this.#detachGrant?.();
    this.#detachGrant = undefined;
    this.#pairedBinding = request?.headers.get(PAIRED_AGENT_BINDING_HEADER) ?? null;
    if (!this.#pairedBinding || !request) return;
    const signal = request.signal;
    const revoke = () => {
      // releaseRoute fences synchronously before notifying the selection owner.
      void Effect.runPromiseWith(Context.empty())(
        this.releaseRoute().pipe(
          Effect.catch(() =>
            Effect.sync(() => this.logger.warn('Live route revoked but selection notification failed.')),
          ),
        ),
      );
    };
    signal.addEventListener('abort', revoke, { once: true });
    this.#detachGrant = () => signal.removeEventListener('abort', revoke);
  }
  // Ephemeral mirror for the current Live call only. Fast and main query the journal.
  readonly checkpoint = new VoiceCheckpoint();
  readonly #handoffs = new Set<string>();
  /** Placement is synchronous for a local screen turn. */
  markFast(runId: string, activity?: string): void {
    const run = this.runs.get(runId);
    if (!run || !this.route || this.route !== run.route) return;
    run.source = 'fast';
    run.activity = activity;
    this.#wakeResults();
  }

  /** The newest step of Fast. New steps are news, so a silence never gets longer while the work moves. */
  fastNews(runId: string, news: WorkNews | undefined): void {
    const run = this.runs.get(runId);
    if (run?.source !== 'fast') return;
    run.news = news;
    if (!news) return;
    this.#cancelReport?.();
    this.#cancelReport = undefined;
    this.#reports = 0;
    this.#watchWork();
  }

  get mainBusy(): boolean {
    return (
      this.#handoffs.size > 0 ||
      this.pending.size > 0 ||
      [...this.runs.values()].some((run) => run.route === this.route && run.source !== 'fast')
    );
  }

  /** Track the actual request, not a session-wide writer lock. Placement transfers
   * ownership to the native run. Delivery is independent of any newer Fast turn. */
  async handoff(
    input: PoVoicePromptRequest,
    admit: (request: PoVoicePromptRequest) => Promise<PoVoiceAdmissionReceipt>,
    origin = input.requestId,
    beside = false,
  ) {
    const route = this.route;
    const id = input.requestId;
    if (
      !route ||
      this.closed ||
      input.isCurrent?.() === false ||
      this.#handoffs.has(id) ||
      !validId(origin) ||
      (input.requestedDelivery !== 'steer' && input.requestedDelivery !== 'followUp') ||
      this.#handoffs.size + this.events.length + this.runs.size >= 128
    )
      throw new Error('The Live Voice route changed before handoff.');
    const conversation = this.history?.conversationId;
    this.#handoffs.add(id);
    rememberBounded(this.voicePromptTexts, normalizeForDedup(input.text), MAX_VOICE_PROMPTS);
    let receipt: PoVoiceAdmissionReceipt | undefined;
    const active = () => {
      if (this.route !== route || !this.#handoffs.has(id)) return false;
      if (conversation === this.history?.conversationId) return true;
      this.#handoffs.delete(id);
      this.#wakeResults();
      return false;
    };
    const release = () => {
      if (!active()) return;
      this.#handoffs.delete(id);
      this.#wakeResults();
    };
    const accepted = (event: PoVoiceAdmissionReceipt) => {
      if (
        !active() ||
        receipt ||
        event.requestId !== id ||
        event.requestedDelivery !== input.requestedDelivery ||
        !(event.admissionKind === 'held_queue'
          ? event.heldEntryId
          : event.admissionKind === 'harness_submission' && event.submissionId)
      )
        return;
      receipt = event;
      if (!beside)
        this.history?.record(id + ':accepted', 'handoff', 'Main received the request. Result pending.', origin);
    };
    const matches = (event: PoVoiceAdmissionReceipt) =>
      active() &&
      receipt &&
      event.requestId === id &&
      event.requestedDelivery === receipt.requestedDelivery &&
      event.admissionKind === receipt.admissionKind &&
      event.submissionId === receipt.submissionId &&
      event.heldEntryId === receipt.heldEntryId;
    try {
      const result = await admit({
        ...input,
        onAdmission: accepted,
        onPlacement: (event) => {
          if (!matches(event) || !validId(event.consumingRunId) || !event.entryId) return;
          this.onRunStart({ runId: event.consumingRunId });
          const run = this.runs.get(event.consumingRunId);
          if (!run || run.route !== route || run.source === 'fast' || run.conversationId !== conversation) return;
          // Work that the person waits for stays so, also when more words join it.
          run.beside = beside && (run.beside ?? (run.source !== 'handoff' && !run.requestIds.length));
          run.source = 'handoff';
          (run.handoffIds ??= []).push(origin);
          if (!beside)
            this.history?.record(
              id + ':placed',
              'handoff',
              'Main started earlier work. Completion not confirmed.',
              origin,
            );
          // Never attribute streamed text from before placement to the new work.
          run.progress = '';
          run.turnId = undefined;
          run.assistantText = undefined;
          run.status = 'failed';
          release();
        },
        onSettlement: (event) => {
          if (!matches(event)) return;
          const outcome = 'Handoff ended without placement. Completion not confirmed.';
          this.checkpoint.result('main', outcome);
          this.history?.record(id + ':unplaced', 'handoff', outcome, origin);
          if (beside) return release();
          this.events.push({
            sequence: ++this.nextSequence,
            kind: 'unplaced',
            requestIds: [],
            handoffIds: [origin],
            resultId: this.sessionIncarnation + ':unplaced:' + id,
            status: 'failed',
            sourceSessionId: this.sessionId,
            sessionIncarnation: this.sessionIncarnation,
            checkpoint: this.checkpoint.summary(),
          });
          release();
          this.onResult?.();
        },
      });
      accepted(result);
      if (
        !receipt ||
        result.requestId !== receipt.requestId ||
        result.requestedDelivery !== receipt.requestedDelivery ||
        result.admissionKind !== receipt.admissionKind ||
        result.submissionId !== receipt.submissionId ||
        result.heldEntryId !== receipt.heldEntryId
      )
        throw new Error('Main session admission was not confirmed.');
    } finally {
      // The host may still deliver a held prompt after losing the admission response.
      if (!receipt) release();
    }
  }

  readonly #resultWaiters = new Set<() => void>();

  #wakeResults(): void {
    for (const wake of this.#resultWaiters) wake();
  }

  readonly #capabilities?: {
    client: Pick<PoHeadlessClient, 'pendingFeedback' | 'answerFeedback'>;
    outcome: () => Promise<string>;
    /** The latest user and assistant messages, oldest first. */
    messages?: (limit: number) => Promise<Array<{ role: 'user' | 'assistant'; text: string }>>;
    /** Optional bounded session metadata (title, workspace label, active modes, work summary). */
    contextMetadata?: () => Promise<LiveSessionContextMetadata | undefined> | LiveSessionContextMetadata | undefined;
  };
  readonly #admitPrompt: (
    text: string,
    context: string | undefined,
    admission: LiveAdmission,
  ) => Promise<PoVoiceAdmissionReceipt>;
  public constructor(
    private readonly sessionId: string,
    private readonly hubToken: string | undefined,
    /** `context` is the call's quoted background; the host keeps it out of the person's visible message. */
    admitPrompt: (
      text: string,
      context: string | undefined,
      admission: LiveAdmission,
    ) => Promise<PoVoiceAdmissionReceipt>,
    private readonly onSelectionChange?: () => void | Promise<void>,
    capabilities?: {
      client: Pick<PoHeadlessClient, 'pendingFeedback' | 'answerFeedback'>;
      outcome: () => Promise<string>;
      /** The latest user and assistant messages, oldest first. */
      messages?: (limit: number) => Promise<Array<{ role: 'user' | 'assistant'; text: string }>>;
      /** Optional bounded session metadata (title, workspace label, active modes, work summary). */
      contextMetadata?: () => Promise<LiveSessionContextMetadata | undefined> | LiveSessionContextMetadata | undefined;
    },
    private readonly telemetry?: AutonomousVoiceTelemetrySink,
    readonly history?: VoiceHistory,
    private readonly logger: VoiceLogger = defaultVoiceLogger,
  ) {
    this.#capabilities = capabilities;
    this.#admitPrompt = admitPrompt;
  }
  public get selectedRoute(): Readonly<Route & { sessionIncarnation: string }> | undefined {
    return this.selected && this.route ? { ...this.route, sessionIncarnation: this.sessionIncarnation } : undefined;
  }

  public get selectedCatalog(): Readonly<LiveAgentCatalog> | undefined {
    return this.selected ? this.catalog : undefined;
  }
  public get nativeTransferAllowed(): boolean {
    return this.selected && this.nativeTransferPermitted;
  }
  public onRunStart(value: unknown): void {
    const runId = record(value)?.runId;
    if (!validId(runId) || this.closed || this.runs.has(runId)) return;
    this.runs.set(runId, {
      conversationId: this.history?.conversationId,
      diagnosticId: crypto.randomUUID(),
      startedAt: Date.now(),
      requestIds: [],
      route: this.route,
      status: 'failed',
      progress: '',
      progressCharacters: 0,
      progressCount: 0,
    });
    this.#watchWork();
    this.#wakeResults();
  }

  /** Somebody speaks in the call, so nobody waits in silence. */
  public callHasWords(): void {
    this.#wordsAt = Date.now();
  }

  /** The work on this call that has gone on for the longest time: that of Fast when it has news, or of the main agent. */
  #longWork(): Run | undefined {
    const runs = [...this.runs.values()].filter(
      (run) => run.route === this.route && run.conversationId === this.history?.conversationId,
    );
    return runs.find((run) => run.source === 'fast' && run.news) ?? runs.find((run) => run.source !== 'fast');
  }

  /** One timer for all runs. Words in the call only move the moment, so nothing has to restart it. */
  #watchWork(): void {
    if (this.#cancelReport || this.closed || !this.route) return;
    const run = this.#longWork();
    if (!run) return;
    const wait = SILENT_WORK_MS * 2 ** Math.min(this.#reports, MAX_SILENT_DOUBLINGS);
    const left = Math.max(run.startedAt, this.#wordsAt) + wait - Date.now();
    this.#cancelReport = Effect.runCallbackWith(Context.empty())(
      Effect.sleep(Math.max(0, left)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            this.#cancelReport = undefined;
            this.#reportWork(wait);
            this.#watchWork();
          }),
        ),
      ),
    );
  }

  #reportWork(wait: number): void {
    const run = this.#longWork();
    if (!run) return;
    const now = Date.now();
    if (now - Math.max(run.startedAt, this.#wordsAt) < wait) return;
    // A question to the person is what everything waits for. Live already asks it.
    if (!this.selected || this.#capabilities?.client.pendingFeedback?.()) return this.callHasWords();
    if (run.source === 'fast' && run.news) {
      this.tell(stillTag(run.news), true);
      this.#reports++;
      return;
    }
    const news = [
      ...(run.doing ? ['Now: ' + run.doing + '.'] : []),
      ...(run.wrote ? ['It last wrote: ' + truncateUtf8HeadTail(run.wrote, REPORT_BYTES).text] : []),
    ].join(' ');
    this.tell(
      workTag(
        { state: 'main agent still works', seconds: Math.round((now - run.startedAt) / 1_000) },
        news && news !== this.#lastReport ? news : 'Nothing new since the last update.',
      ),
      true,
    );
    this.#lastReport = news;
    this.#reports++;
  }

  #stopReports(): void {
    this.#cancelReport?.();
    this.#cancelReport = undefined;
    this.#reports = 0;
    this.#lastReport = '';
  }

  /**
   * Stream only new visible text. Without a run ID, skip ambiguous updates rather than guessing.
   */
  public onMessageUpdate(value: unknown): void {
    const message = record(record(value)?.message);
    const route = this.route;
    if (!route || message?.role !== 'assistant') return;
    const source = record(value)?.runId;
    const candidates = [...this.runs].filter(
      ([id, run]) => run.route === route && (source === undefined || id === source),
    );
    if (candidates.length !== 1) return;
    const [runId, run] = candidates[0]!;
    const text = visibleText(message.content) ?? '';
    const seen = run.messageText ?? '';
    const delta = text.startsWith(seen) ? text.slice(seen.length) : text;
    run.messageText = text;
    if (text.trim()) run.wrote = text;
    const room = MAX_PROGRESS_CHARACTERS - run.progressCharacters;
    if (!delta || room <= 0) return;
    run.progress += delta.slice(0, room);
    run.progressCharacters += Math.min(delta.length, room);
    run.flush ??= this.scheduleProgress(runId);
  }

  /**
   * Mirrors newly committed typed user messages as quiet context without re-admitting them as prompts.
   * Deduplicates against startup history, Voice-originated turns, and duplicate message_end deliveries.
   */
  public onMessageEnd(value: unknown): void {
    if (this.closed || !this.route) return;
    const event = record(value);
    const message = record(event?.message);
    if (message?.role !== 'user') return;
    const details = record(message.details);
    if (details?.voice === true || details?.relayId !== undefined) return;
    const raw = typeof message.content === 'string' ? message.content : (visibleText(message.content) ?? '');
    if (!raw.trim()) return;
    // Any <voice_context marker indicates a Voice-originated admission even before receipt matching.
    const isVoiceTagged = raw.includes('<voice_context');
    const stripped = stripVoiceContext(raw);
    if (!stripped) return;
    const normalized = normalizeForDedup(stripped);
    if (isVoiceTagged) {
      rememberBounded(this.voicePromptTexts, normalized, MAX_VOICE_PROMPTS);
      return;
    }
    if (this.voicePromptTexts.has(normalized)) {
      this.voicePromptTexts.delete(normalized);
      return;
    }
    if (this.seenUserMessages.has(normalized) || this.lastMirroredUserMessage === normalized) return;
    rememberBounded(this.seenUserMessages, normalized, MAX_SEEN_USER_MESSAGES);
    this.lastMirroredUserMessage = normalized;
    const bounded = truncateUtf8HeadTail(stripped, LIVE_MESSAGE_MAX_BYTES);
    const runId = validId(event?.runId) ? event.runId : undefined;
    const run = runId ? this.runs.get(runId) : undefined;
    this.pushContextEvent({
      kind: 'typed_user_message',
      requestIds: run && run.route === this.route ? [...run.requestIds] : [],
      ...(runId ? { runId } : {}),
      text: bounded.text,
    });
  }

  /**
   * Mirrors public tool-execution transitions as short, coalesced semantic milestones.
   * Never reads, stores, or transmits raw arguments, paths, commands, or outputs.
   */
  public onToolExecutionStart(value: unknown): void {
    if (this.closed || !this.route) return;
    const event = record(value);
    const toolName = typeof event?.toolName === 'string' ? event.toolName : '';
    const label = publicToolMilestone(toolName);
    if (!label) return;
    const runId = validId(event?.runId) ? event.runId : undefined;
    const run = runId ? this.runs.get(runId) : undefined;
    const requestIds = run && run.route === this.route ? [...run.requestIds] : [];
    const working = run ?? this.#longWork();
    if (working && working.source !== 'fast') working.doing = label;
    if (label === this.lastMilestoneLabel && !this.pendingMilestone) return;
    if (this.pendingMilestone?.label === label) return;
    const now = Date.now();
    const waitMs = MILESTONE_COALESCE_MS - (now - this.lastMilestoneAt);
    if (waitMs <= 0) {
      this.emitMilestone({ label, runId, requestIds });
      return;
    }
    this.pendingMilestone = { label, ...(runId ? { runId } : {}), requestIds };
    this.cancelMilestoneTimer ??= Effect.runCallbackWith(Context.empty())(
      Effect.sleep(waitMs).pipe(Effect.andThen(Effect.sync(() => this.flushPendingMilestone()))),
    );
  }

  private flushPendingMilestone(): void {
    this.cancelMilestoneTimer = undefined;
    const pending = this.pendingMilestone;
    this.pendingMilestone = undefined;
    if (!pending || this.closed || !this.route) return;
    if (pending.label === this.lastMilestoneLabel) return;
    this.emitMilestone(pending);
  }

  private emitMilestone(milestone: { label: string; runId?: string; requestIds: string[] }): void {
    this.lastMilestoneLabel = milestone.label;
    this.lastMilestoneAt = Date.now();
    this.pushContextEvent({
      kind: 'tool_milestone',
      requestIds: milestone.requestIds,
      ...(milestone.runId ? { runId: milestone.runId } : {}),
      text: milestone.label,
    });
  }

  private pushContextEvent(input: {
    kind: LiveAgentContextEvent['kind'];
    requestIds: string[];
    runId?: string;
    text: string;
  }): void {
    const sequence = ++this.nextContextSequence;
    if (this.contextEvents.length >= MAX_CONTEXT_EVENTS) this.contextEvents.shift();
    this.contextEvents.push({
      sequence,
      kind: input.kind,
      eventId: `${this.sessionIncarnation}:ctx:${String(sequence)}`,
      requestIds: input.requestIds,
      ...(input.runId ? { runId: input.runId } : {}),
      text: input.text,
      sourceSessionId: this.sessionId,
      sessionIncarnation: this.sessionIncarnation,
    });
    this.onResult?.();
    this.#wakeResults();
  }

  private resetContextMirrorState(): void {
    this.onRouteReset?.();
    this.#stopReports();
    this.callHasWords();
    this.checkpoint.clear();
    this.#handoffs.clear();
    this.cancelMilestoneTimer?.();
    this.cancelMilestoneTimer = undefined;
    this.pendingMilestone = undefined;
    this.lastMilestoneLabel = undefined;
    this.lastMilestoneAt = 0;
    this.lastMirroredUserMessage = undefined;
    this.seenUserMessages.clear();
    this.voicePromptTexts.clear();
    this.contextEvents.length = 0;
  }

  public onTurnEnd(value: unknown): void {
    const turn = record(value);
    const run = this.runs.get(String(turn?.runId));
    const message = record(turn?.message);
    // The next turn streams a new message from its start.
    if (run) run.messageText = undefined;
    if (!run || this.route !== run.route || message?.role !== 'assistant' || message.stopReason === 'toolUse') return;
    run.turnId = validId(turn?.turnId) ? turn.turnId : undefined;
    run.status = message.stopReason === 'stop' ? 'completed' : message.stopReason === 'aborted' ? 'aborted' : 'failed';
    run.assistantText = visibleText(message.content);
  }

  public onSettled(value: unknown): void {
    const runId = record(value)?.runId;
    if (typeof runId !== 'string') return;
    const run = this.runs.get(runId);
    if (!run) return;
    run.flush?.();
    this.runs.delete(runId);
    if (!this.#longWork()) this.#stopReports();
    if (this.runs.size === 0) {
      this.cancelMilestoneTimer?.();
      this.cancelMilestoneTimer = undefined;
      this.pendingMilestone = undefined;
      this.lastMilestoneLabel = undefined;
    }
    if (!this.route || this.route !== run.route) return;
    if (run.conversationId !== this.history?.conversationId) {
      this.#wakeResults();
      return;
    }
    if (run.requestIds.length)
      recordVoiceStage(this.telemetry, 'liveAgentSession', {
        stage: 'settlement',
        consumption_run_id: run.diagnosticId,
        settlement_ms: Math.max(0, Date.now() - run.startedAt),
      });
    if (run.beside && !run.assistantText?.trim()) {
      this.#wakeResults();
      return;
    }
    const shared = run.requestIds.length > 0 || run.source === 'handoff';
    if (shared) {
      const outcome = run.status === 'completed' && run.assistantText ? run.assistantText : 'No completion confirmed.';
      const report = [run.activity, outcome].filter(Boolean).join(' ');
      this.checkpoint.result(run.source === 'fast' ? 'fast' : 'main', report);
      if (run.source === 'fast') this.history?.record(runId + ':result', 'fast', report, run.requestIds.at(-1));
      else
        for (const origin of run.handoffIds ?? [])
          this.history?.record(
            runId + ':handoff:' + origin,
            'handoff',
            run.status === 'completed' && run.assistantText
              ? 'Main returned a reply for the earlier handoff.'
              : outcome,
            origin,
          );
    }
    const boundedFinal = run.assistantText === undefined ? undefined : boundFinalAssistantText(run.assistantText);
    this.events.push({
      sequence: ++this.nextSequence,
      requestIds: run.requestIds,
      ...(run.handoffIds ? { handoffIds: run.handoffIds } : {}),
      runId,
      ...(run.turnId ? { turnId: run.turnId } : {}),
      resultId: `${this.sessionIncarnation}:${runId}:${run.turnId ?? 'final'}`,
      ...(boundedFinal === undefined ? {} : { assistantText: boundedFinal.text }),
      ...(shared ? { checkpoint: this.checkpoint.summary() } : {}),
      status: run.status,
      sourceSessionId: this.sessionId,
      sessionIncarnation: this.sessionIncarnation,
    });
    this.onResult?.();
    this.#wakeResults();
  }

  /** Speaks one line while the work goes on. Resolves when the person has about heard it. */
  public async say(text: string, signal: AbortSignal, context = Context.empty()): Promise<boolean> {
    const route = this.route;
    if (!route || !this.selected || this.closed) return false;
    const runId = [...this.runs].find(([, run]) => run.route === route)?.[0] ?? 'narration';
    this.events.push({
      sequence: ++this.nextSequence,
      kind: 'spoken',
      requestIds: [],
      runId,
      resultId: `${this.sessionIncarnation}:say:${crypto.randomUUID()}`,
      assistantText: text,
      status: 'completed',
      sourceSessionId: this.sessionId,
      sessionIncarnation: this.sessionIncarnation,
    });
    this.onResult?.();
    this.#wakeResults();
    await Effect.runPromiseWith(context)(Effect.sleep(speechMilliseconds(text)), { signal });
    return this.route === route;
  }

  /** One event of the work, as a tag. The voice keeps talking and working, and nothing waits for it. */
  public tell(tag: string, aloud: boolean): void {
    if (!this.route || !this.selected || this.closed || !tag || this.events.length >= MAX_PROGRESS_QUEUE) return;
    const { route } = this;
    if (aloud) this.callHasWords();
    this.events.push({
      sequence: ++this.nextSequence,
      kind: aloud ? 'cue' : 'screen',
      requestIds: [],
      runId: [...this.runs].find(([, run]) => run.route === route)?.[0] ?? 'update',
      resultId: `${this.sessionIncarnation}:update:${crypto.randomUUID()}`,
      assistantText: tag,
      status: 'completed',
      sourceSessionId: this.sessionId,
      sessionIncarnation: this.sessionIncarnation,
    });
    this.onResult?.();
    this.#wakeResults();
  }

  private scheduleProgress(runId: string): () => void {
    return Effect.runCallbackWith(Context.empty())(
      Effect.sleep(PROGRESS_FLUSH_MS).pipe(Effect.andThen(Effect.sync(() => this.flushProgress(runId)))),
    );
  }

  private flushProgress(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.flush = undefined;
    if (!this.route || run.route !== this.route || run.conversationId !== this.history?.conversationId) {
      run.progress = '';
      return;
    }
    if (!run.progress) return;
    if (this.events.length >= MAX_PROGRESS_QUEUE) {
      run.flush = this.scheduleProgress(runId);
      return;
    }
    run.progressCount += 1;
    this.events.push({
      sequence: ++this.nextSequence,
      kind: 'progress',
      requestIds: [...run.requestIds],
      runId,
      resultId: `${this.sessionIncarnation}:${runId}:progress:${String(run.progressCount)}`,
      assistantText: run.progress,
      status: 'completed',
      sourceSessionId: this.sessionId,
      sessionIncarnation: this.sessionIncarnation,
    });
    run.progress = '';
    this.onResult?.();
    this.#wakeResults();
  }

  public close(): void {
    this.closed = true;
    this.selected = false;
    this.catalog = undefined;
    this.nativeTransferPermitted = false;
    this.#bindGrant();
    this.route = undefined;
    this.#wakeResults();
    this.pending.clear();
    for (const run of this.runs.values()) run.flush?.();
    this.runs.clear();
    this.events.length = 0;
    this.resetContextMirrorState();
  }

  /** Drop the route here too, for when the global Live ended without revoking it. */
  public release(): Promise<void> {
    return Effect.runPromiseWith(Context.empty())(this.releaseRoute());
  }

  private readonly releaseRoute = Effect.fnUntraced({ self: this }, function* () {
    this.selected = false;
    this.catalog = undefined;
    this.nativeTransferPermitted = false;
    this.#bindGrant();
    this.route = undefined;
    this.#wakeResults();
    this.pending.clear();
    // Nobody acknowledges results for a revoked route; keeping them would block the next prepare forever.
    this.events.length = 0;
    this.resetContextMirrorState();
    yield* this.#notifySelection();
  });

  #notifySelection() {
    return Effect.tryPromise({ try: async () => this.onSelectionChange?.(), catch: voiceBoundaryFailure });
  }

  public async fetch(request: Request, mediaRegistration?: PoHubMediaRegistration): Promise<Response> {
    if (!this.hubToken || request.headers.get('authorization') !== `Bearer ${this.hubToken}`)
      return reject('Not found.', 404);
    return this.handle(request, mediaRegistration);
  }

  /** The protocol behind `fetch`, called in-process by the host-wide companion this session attached to. */
  public handle(request: Request, mediaRegistration?: PoHubMediaRegistration): Promise<Response> {
    return Effect.runPromiseWith(Context.empty())(this.handleRequest({ request, mediaRegistration }));
  }

  private readonly handleRequest = Effect.fnUntraced({ self: this }, function* (input: AgentRequest) {
    const { request, mediaRegistration } = input;
    if (this.closed) return reject('Pi agent session is closed.', 503);
    const url = new URL(request.url);
    const path = url.pathname;
    const binding = request.headers.get(PAIRED_AGENT_BINDING_HEADER);
    if (request.method === 'GET' && path === '/live/agent')
      return Response.json({
        available: true,
        sourceSessionId: this.sessionId,
        sessionIncarnation: this.sessionIncarnation,
      });
    if (request.method === 'GET' && path === '/live/agent/feedback')
      return Response.json(this.#capabilities?.client.pendingFeedback?.() ?? null);
    if (request.method === 'GET' && path === '/live/agent/outcome')
      return Response.json({
        text: this.#capabilities
          ? boundedText(
              yield* Effect.tryPromise({ try: () => this.#capabilities!.outcome(), catch: voiceBoundaryFailure }),
              1024,
            )
          : '',
      });
    if (request.method === 'GET' && path === '/live/agent/messages') {
      const limit = Number(url.searchParams.get('limit'));
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) return reject('Invalid message limit.', 400);
      if (!this.#capabilities?.messages) return reject('This session cannot share its messages.', 503);
      const messages = yield* Effect.tryPromise({
        try: () => this.#capabilities!.messages!(limit),
        catch: voiceBoundaryFailure,
      });
      let truncated = false;
      const boundedMessages = messages.slice(-limit).map(({ role, text }) => {
        if (role === 'user') {
          const stripped = stripVoiceContext(text);
          if (stripped) rememberBounded(this.seenUserMessages, normalizeForDedup(stripped), MAX_SEEN_USER_MESSAGES);
        }
        const bounded = truncateUtf8HeadTail(text, LIVE_MESSAGE_MAX_BYTES);
        if (bounded.truncated) truncated = true;
        return { role, text: bounded.text };
      });
      const question = this.#capabilities.client.pendingFeedback?.() ?? null;
      const rawMetadata = this.#capabilities.contextMetadata
        ? yield* Effect.tryPromise({
            try: async () => await this.#capabilities!.contextMetadata!(),
            catch: voiceBoundaryFailure,
          }).pipe(Effect.catch(() => Effect.succeed(undefined)))
        : undefined;
      const metadata = normalizeContextMetadata(record(rawMetadata));
      return Response.json({
        sessionIncarnation: this.sessionIncarnation,
        messages: boundedMessages,
        question,
        pendingQuestionCount: question ? 1 : 0,
        phase: metadata.phase ?? (this.runs.size > 0 ? 'working' : 'idle'),
        ...(metadata.title ? { title: metadata.title } : {}),
        ...(metadata.workspaceLabel ? { workspaceLabel: metadata.workspaceLabel } : {}),
        ...(metadata.activeModes ? { activeModes: metadata.activeModes } : {}),
        ...(metadata.workSummary ? { workSummary: metadata.workSummary } : {}),
        ...(truncated ? { truncated: true } : {}),
      });
    }
    const body =
      request.method === 'POST'
        ? record(
            yield* Effect.tryPromise({ try: () => request.json(), catch: voiceBoundaryFailure }).pipe(
              Effect.catch(() => Effect.succeed(undefined)),
            ),
          )
        : undefined;
    if (this.closed) return reject('Pi agent session is closed.', 503);
    if (binding && request.signal.aborted) return reject('The Voice grant expired.', 403);
    if (request.method === 'POST' && path === '/live/agent/prepare') {
      if (binding && this.route && binding !== this.#pairedBinding)
        return reject('The Voice route is already bound.', 403);
      if (
        !validId(body?.activationId) ||
        !Number.isSafeInteger(body?.routeGeneration) ||
        (body?.routeGeneration as number) < 1 ||
        !validId(body?.transactionId)
      )
        return reject('Invalid live agent route.', 400);
      const origin = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
      if (origin.status !== 'ok' && origin.status !== 'absent') return reject('Invalid Voice origin metadata.', 400);
      if (this.#hasRouteWork(this.route)) return reject('The Pi agent still has live Voice work.');
      if (this.selected) {
        this.selected = false;
        this.catalog = undefined;
        this.nativeTransferPermitted = false;
        const prior = this.route;
        yield* this.#notifySelection();
        if (this.closed || this.route !== prior || this.selected) return reject('The live Pi agent route is stale.');
      }
      if (binding && request.signal.aborted) return reject('The Voice grant expired.', 403);
      this.#bindGrant(request);
      this.route = {
        activationId: body.activationId,
        routeGeneration: body.routeGeneration as number,
        transactionId: body.transactionId,
        ...(origin.status === 'ok' ? { client: origin.metadata } : {}),
        ...(mediaRegistration ? { mediaRegistration } : {}),
      };
      this.resetContextMirrorState();
      this.#wakeResults();
      // Only native runs can outlive their route. An old Fast receipt must never
      // resume as an unsolicited main result in a new activation.
      for (const [id, run] of this.runs) {
        if (run.source === 'fast' || run.conversationId !== this.history?.conversationId) {
          run.flush?.();
          this.runs.delete(id);
          continue;
        }
        run.route = this.route;
        run.source = undefined;
        run.handoffIds = undefined;
        run.beside = undefined;
        run.activity = undefined;
        run.requestIds = [];
      }
      this.#watchWork();
      return Response.json({
        sourceSessionId: this.sessionId,
        sessionIncarnation: this.sessionIncarnation,
        routeGeneration: this.route.routeGeneration,
      });
    }
    const route = this.route;
    const requested = request.method === 'GET' ? Object.fromEntries(url.searchParams) : body;
    if (
      !route ||
      binding !== this.#pairedBinding ||
      requested?.activationId !== route.activationId ||
      Number(requested.routeGeneration) !== route.routeGeneration ||
      requested.sessionIncarnation !== this.sessionIncarnation
    )
      return reject('The live Pi agent route is stale.');
    if (request.method === 'POST' && path === '/live/agent/select') {
      if (body?.transactionId !== route.transactionId) return reject('The selected Voice route is stale.');
      const catalog = record(body?.catalog);
      if (
        typeof body?.nativeTransferAllowed !== 'boolean' ||
        (binding && body.nativeTransferAllowed) ||
        !validId(catalog?.revision) ||
        !validDevices(catalog.devices) ||
        !Array.isArray(catalog.targets) ||
        catalog.targets.length > 256 ||
        catalog.targets.some((target: unknown) => {
          const item = record(target);
          return (
            !item ||
            (item.sessionId !== undefined &&
              (typeof item.sessionId !== 'string' || !item.sessionId.trim() || item.sessionId.length > 512)) ||
            !Number.isSafeInteger(item.order) ||
            (item.order as number) < 1 ||
            (item.order as number) > 256 ||
            typeof item.label !== 'string' ||
            item.label.length > 80
          );
        })
      )
        return reject('Invalid live Voice target catalog.', 400);
      const next = {
        revision: catalog.revision,
        devices: catalog.devices,
        targets: catalog.targets as LiveAgentCatalog['targets'],
      };
      const changed =
        !this.selected ||
        this.catalog?.revision !== next.revision ||
        JSON.stringify(this.catalog.devices) !== JSON.stringify(next.devices) ||
        this.nativeTransferPermitted !== body.nativeTransferAllowed;
      if (this.#publishing === route) return reject('Live Voice route publication is pending.');
      if (!changed) return Response.json({ selected: true });
      const previous = { selected: this.selected, catalog: this.catalog, permitted: this.nativeTransferPermitted };
      this.#publishing = route;
      this.catalog = next;
      this.nativeTransferPermitted = body.nativeTransferAllowed;
      this.selected = true;
      const published = yield* Effect.exit(this.#notifySelection());
      if (this.#publishing === route) this.#publishing = undefined;
      if (this.closed || this.route !== route || !this.selected) return reject('The live Pi agent route is stale.');
      if (published._tag === 'Failure') {
        this.selected = previous.selected;
        this.catalog = previous.catalog;
        this.nativeTransferPermitted = previous.permitted;
        yield* this.#notifySelection().pipe(
          Effect.catch(() => Effect.sync(() => this.logger.warn('Live Voice route rollback could not be published.'))),
        );
        return reject('Live Voice route publication failed.', 503);
      }
      return Response.json({ selected: true });
    }
    if (request.method === 'POST' && (path === '/live/agent/revoke' || path === '/live/agent/fence')) {
      if (body?.transactionId !== route.transactionId) return reject('The revoked Voice route is stale.');
      yield* this.releaseRoute();
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && path === '/live/agent/admit') {
      const requestId = body?.requestId;
      const transcript = body?.transcript;
      const context = body?.context;
      if (
        !validId(requestId) ||
        typeof transcript !== 'string' ||
        !transcript.trim() ||
        (context !== undefined && typeof context !== 'string') ||
        new TextEncoder().encode(context ? `${transcript}\n\n${context}` : transcript).byteLength > 16 * 1024 ||
        (body?.feedbackId !== undefined && !validId(body.feedbackId)) ||
        body?.intent !== 'immediate'
      )
        return reject('Invalid live Voice request.', 400);
      const feedback = this.#capabilities?.client.pendingFeedback?.();
      if (body.feedbackId !== undefined || feedback) {
        const response = yield* this.#answerFeedback(body.feedbackId, transcript, route);
        return Response.json({ admitted: true, requestId, feedback: response });
      }
      if (this.pending.size + this.#handoffs.size + this.runs.size + this.events.length >= 128)
        return reject('Live Voice results must be acknowledged before new admission.');
      if (
        this.pending.has(requestId) ||
        [...this.runs.values()].some((item) => item.requestIds.includes(requestId)) ||
        this.events.some((event) => event.requestIds.includes(requestId))
      )
        return reject('Live Voice request already admitted.');
      const item: PendingRequest = { queuedAt: Date.now(), correlation: crypto.randomUUID() };
      this.pending.set(requestId, item);
      rememberBounded(this.voicePromptTexts, normalizeForDedup(transcript), MAX_VOICE_PROMPTS);
      this.#wakeResults();
      // A prepared route can accept work before selection. Once selected, never downgrade it.
      const { mediaRegistration: registration } = route;
      const selectedAtAdmission = this.selected;
      const isRouteCurrent = () =>
        !this.closed &&
        this.route === route &&
        route.mediaRegistration === registration &&
        (!selectedAtAdmission || this.selected);
      const isCurrent = () => isRouteCurrent() && this.pending.get(requestId) === item;
      const matches = (event: PoVoiceAdmissionReceipt) =>
        isCurrent() &&
        event.requestId === requestId &&
        event.admissionKind === item.receipt?.admissionKind &&
        event.submissionId === item.receipt.submissionId &&
        event.heldEntryId === item.receipt.heldEntryId;
      // Admission may synchronously place and even finish before the bridge promise resolves.
      const onAdmission = (receipt: PoVoiceAdmissionReceipt) => {
        if (
          !isCurrent() ||
          item.receipt ||
          receipt.requestId !== requestId ||
          receipt.requestedDelivery !== 'steer' ||
          !(receipt.admissionKind === 'held_queue' ? receipt.heldEntryId : receipt.submissionId)
        )
          return;
        item.receipt = receipt;
        recordVoiceStage(this.telemetry, 'liveAgentSession', {
          stage: 'admission',
          correlation_id: item.correlation,
          admission: 'accepted',
          placement: 'pending',
        });
      };
      const result = yield* Effect.exit(
        Effect.tryPromise({
          try: () =>
            this.#admitPrompt(transcript, context || undefined, {
              registration,
              isRouteCurrent,
              clientMetadata: route.client,
              requestId,
              requestedDelivery: 'steer',
              isCurrent,
              onAdmission,
              onPlacement: (event) => {
                if (!matches(event) || !validId(event.consumingRunId) || !event.entryId) return;
                this.onRunStart({ runId: event.consumingRunId });
                const run = this.runs.get(event.consumingRunId)!;
                if (run.route !== route) return;
                this.pending.delete(requestId);
                this.#wakeResults();
                // Text from before the steering boundary cannot answer this request.
                run.progress = '';
                run.assistantText = undefined;
                run.turnId = undefined;
                run.status = 'failed';
                run.requestIds.push(requestId);
                this.checkpoint.placed(transcript, context);
                if (event.submissionId?.startsWith('fast-') && event.consumingRunId.startsWith('fast-'))
                  this.history?.record(event.submissionId, 'person', transcript, requestId);
                recordVoiceStage(this.telemetry, 'liveAgentSession', {
                  stage: 'consumption',
                  correlation_id: item.correlation,
                  consumption_run_id: run.diagnosticId,
                  queue_age_ms: Math.max(0, Date.now() - item.queuedAt),
                });
              },
              onSettlement: (event) => {
                // Placed work closes through agent_settled; removed or expired inputs have no run.
                if (!matches(event)) return;
                this.pending.delete(requestId);
                this.events.push({
                  sequence: ++this.nextSequence,
                  kind: 'unplaced',
                  requestIds: [requestId],
                  resultId: item.correlation,
                  status: 'failed',
                  sourceSessionId: this.sessionId,
                  sessionIncarnation: this.sessionIncarnation,
                });
                this.onResult?.();
                this.#wakeResults();
              },
            }),
          catch: voiceBoundaryFailure,
        }),
      );
      if (result._tag === 'Success') {
        onAdmission(result.value);
        if (item.receipt && this.route === route) return Response.json({ admitted: true, ...item.receipt });
      }
      if (isCurrent()) {
        this.pending.delete(requestId);
        this.#wakeResults();
      }
      recordVoiceStage(this.telemetry, 'liveAgentSession', {
        stage: 'admission',
        correlation_id: item.correlation,
        admission: 'uncertain',
        placement: 'pending',
      });
      return reject('Native Pi admission is uncertain.', 503);
    }
    if (request.method === 'GET' && path === '/live/agent/results') {
      const after = Number(url.searchParams.get('after'));
      if (!Number.isSafeInteger(after) || after < 0 || after > this.nextSequence)
        return reject('Invalid result cursor.', 400);
      const afterContextParam = url.searchParams.get('afterContext');
      const afterContext = afterContextParam === null ? 0 : Number(afterContextParam);
      if (!Number.isSafeInteger(afterContext) || afterContext < 0 || afterContext > this.nextContextSequence)
        return reject('Invalid context cursor.', 400);
      const waitMs = Number(url.searchParams.get('waitMs'));
      if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > PAIRED_AGENT_RESULTS_WAIT_MS)
        return reject('Invalid result wait.', 400);
      if (
        waitMs &&
        after === this.nextSequence &&
        (afterContextParam === null || afterContext === this.nextContextSequence) &&
        !request.signal.aborted
      ) {
        yield* Effect.callback<void>((resume) => {
          const wake = () => {
            cleanup();
            resume(Effect.void);
          };
          this.#resultWaiters.add(wake);
          request.signal.addEventListener('abort', wake, { once: true });
          const cleanup = () => {
            this.#resultWaiters.delete(wake);
            request.signal.removeEventListener('abort', wake);
          };
          return Effect.sync(cleanup);
        }).pipe(Effect.timeoutOption(waitMs));
      }
      if (request.signal.aborted) return reject('Result request aborted.', 499);
      if (this.closed || route !== this.route) return reject('The live Pi agent route is stale.');
      return Response.json({
        cursor: this.nextSequence,
        contextCursor: this.nextContextSequence,
        pendingRequestIds: [...this.pending.keys()],
        activeRuns: [...this.runs].filter(([, run]) => run.route === route).map(([runId]) => ({ runId })),
        events: this.events.filter((event) => event.sequence > after),
        contextEvents: this.contextEvents.filter((event) => event.sequence > afterContext),
      });
    }
    if (request.method === 'POST' && path === '/live/agent/results/ack') {
      const cursor = body?.cursor;
      if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor > this.nextSequence || cursor < 0)
        return reject('Invalid result acknowledgement.', 400);
      const contextCursor = body?.contextCursor;
      if (
        contextCursor !== undefined &&
        (typeof contextCursor !== 'number' ||
          !Number.isSafeInteger(contextCursor) ||
          contextCursor > this.nextContextSequence ||
          contextCursor < 0)
      )
        return reject('Invalid context acknowledgement.', 400);
      while (this.events[0] && this.events[0].sequence <= cursor) this.events.shift();
      if (contextCursor !== undefined) {
        while (this.contextEvents[0] && this.contextEvents[0].sequence <= contextCursor) this.contextEvents.shift();
      }
      return new Response(null, { status: 204 });
    }
    return reject('Not found.', 404);
  });

  readonly #answerFeedback = Effect.fnUntraced({ self: this }, function* (id: unknown, text: string, route: Route) {
    const client = this.#capabilities?.client;
    const question = client?.pendingFeedback?.();
    if (!question || (id !== undefined && id !== question.id)) return { stale: true };
    if (id === undefined) return { clarify: question.labels ?? [] };
    const answer = (value: string) => client?.answerFeedback?.(question.id, value) === true;
    if (question.kind === 'input') return answer(text) ? { answered: text } : { stale: true };
    const normalize = (value: string) =>
      value
        .replace(/^\[[ x]\]\s/iu, '')
        .trim()
        .toLocaleLowerCase();
    const matches = question.labels?.filter((label) => normalize(label) === normalize(text)) ?? [];
    if (matches.length === 1) return answer(matches[0]!) ? { answered: matches[0] } : { stale: true };
    const custom = question.labels?.find((label) => label === 'Type something.');
    if (!custom) return { clarify: question.labels ?? [] };
    if (!answer(custom)) return { stale: true };
    // Questionnaire continuation installs the input asynchronously after select resolves.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      yield* Effect.sleep(1);
      if (this.closed || route !== this.route) return { stale: true };
      const next = client?.pendingFeedback?.();
      if (next && next.id !== question.id) {
        if (
          next.kind === 'input' &&
          next.title === question.title.replace(/ \(choose options, then Next\)$/u, '') &&
          client?.answerFeedback?.(next.id, text)
        )
          return { answered: text };
        return { clarify: next.labels ?? [] };
      }
    }
    return { clarify: [] };
  });

  #hasRouteWork(route: Route | undefined): boolean {
    if (this.events.length || this.#handoffs.size) return true;
    if (!route) return false;
    return this.pending.size > 0 || [...this.runs.values()].some((run) => run.route === route);
  }
}
