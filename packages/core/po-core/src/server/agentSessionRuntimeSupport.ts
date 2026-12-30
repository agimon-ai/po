import { type PoMutableLive } from '@agimon-ai/po-contract';
import { type Context } from '@agimon-ai/po-contract/context';

import {
  type ActivityRunPage,
  type ActivityRunRequest,
  type GroupedTranscriptPage,
  type TranscriptItemsPage,
  type TranscriptItemsRequest,
  type GroupedTranscriptPageRequest,
  type SessionDeliveryLookupRequest,
  type SessionDeliveryLookupResponse,
  type SessionDeliverySubmitRequest,
  type SessionDeliverySubmitResponse,
  type SessionService,
  type SessionMessageArgs,
  type PromptArgs,
  type SessionServiceState,
  type SessionLive,
  type SessionLiveTool,
  type SessionPhase,
  type TranscriptPage,
  type TranscriptPageRequest,
  type SessionStats,
} from '../exports/sessionProtocol';
import type { PoClientMetadata } from '../schemas/clientMetadata';
import type { PoHubMediaRegistration } from '../schemas/hubChannel';
import type { HumanActor } from '../schemas/humanIdentity';
import { type PersonColorScheme } from '../schemas/personColorScheme';
import type { PromptReceiptRequest } from '../services/durableQueue';
import { observe, type ServerTelemetry } from '../services/serverTelemetry';
import type { DirectHarnessRuntime, DirectHarnessFrame } from '../types/server/directHarnessRuntime';

/** Operation id that tunnels Stop all over abortOperation (po.session@1 fingerprint unchanged). */
export const STOP_ALL_OPERATION = 'po.stop_all';

export const SETTLED = 'agent_settled';
export const PROMPT_LATENCY_EVENT = 'po_server.prompt_latency';
export const SELECTION_COMMANDS = new Set(['preset', 'domains', 'profile', 'mode']);

/** How each attach frame moves `live.phase`; idle clears `live`. */
export const LIVE_PHASES = new Map<unknown, SessionPhase>([
  ['agent_start', 'turn'],
  ['agent_settled', 'idle'],
  ['compaction_start', 'compaction'],
  ['compaction_end', 'idle'],
  ['auto_retry_start', 'retry'],
  ['auto_retry_end', 'turn'],
]);
/**
 * Pi streams partials near 100 Hz; `live` takes at most one write per window, so 15 a second per session.
 * ponytail: tuned on the S7 bench (8 children, 4 bash tails growing 1.6 KB/s each): 18.5 KB/s, p95 64 ms.
 * Output faster than that streams at its own rate; cap tool tails or slow tool writes if real runs exceed 20 KB/s.
 */
export const LIVE_WRITE_INTERVAL_MS = 66;

export function isSelectionCommand(text: string): boolean {
  const match = /^\/(\S+)/.exec(text);
  return match !== null && SELECTION_COMMANDS.has(match[1]!);
}

export function parts(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((part) => typeof part === 'object' && part !== null) : [];
}

/** Pi's streaming assistant message, cut to the strict-JSON parts a client renders. */
export function liveMessage(message: Record<string, unknown>): NonNullable<SessionLive['message']> {
  const content: NonNullable<SessionLive['message']>['content'] = [];
  for (const part of parts(message.content)) {
    if (part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
    if (part.type === 'thinking' && typeof part.thinking === 'string')
      content.push({
        type: 'thinking',
        thinking: part.thinking,
        ...(part.redacted === true ? { redacted: true as const } : {}),
      });
  }
  const usage = message.usage;
  const cost = typeof usage === 'object' && usage !== null && 'cost' in usage ? usage.cost : undefined;
  const total = typeof cost === 'object' && cost !== null && 'total' in cost ? cost.total : undefined;
  return {
    ...(typeof total === 'number' && Number.isFinite(total) ? { usage: { cost: { total } } } : {}),
    role: 'assistant',
    content,
    model: typeof message.model === 'string' ? message.model : '',
    timestamp: typeof message.timestamp === 'number' ? message.timestamp : 0,
  };
}

/** A strict JSON copy: undefined properties drop out and the result shares nothing with the source. */
export function jsonCopy<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function liveResult(result: Record<string, unknown>): NonNullable<SessionLiveTool['partialResult']> {
  const content: NonNullable<SessionLiveTool['partialResult']>['content'] = [];
  for (const part of parts(result.content)) {
    if (part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
    if (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string')
      content.push({ type: 'image', data: part.data, mimeType: part.mimeType });
  }
  return {
    content,
    ...(result.details === undefined ? {} : { details: jsonCopy(result.details) }),
  };
}

export type PromptLatency = {
  readonly startedAt: number;
  lastStageAt: number;
  readonly reported: Set<string>;
  // Set at the first assistant message_end: later messages cannot supply first_response.
  responseEnded?: boolean;
};

export const hasVisibleText = (message: { content?: unknown }): boolean =>
  typeof message.content === 'string'
    ? message.content.trim() !== ''
    : Array.isArray(message.content) &&
      message.content.some(
        (part: { type?: unknown; text?: unknown }) =>
          part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '',
      );

export async function sessionStats(runtime: DirectHarnessRuntime, sessionId: string): Promise<SessionStats> {
  const stored = await runtime.getSessionStats();
  const { contextUsage } = stored;
  return {
    sessionId,
    totalMessages: stored.messageCount,
    tokens: {
      input: stored.usage.input,
      output: stored.usage.output,
      cacheRead: stored.usage.cacheRead,
      cacheWrite: stored.usage.cacheWrite,
      total: stored.usage.totalTokens,
    },
    cost: stored.usage.cost.total,
    ...(stored.costBreakdown === undefined ? {} : { costBreakdown: stored.costBreakdown }),
    ...(contextUsage === undefined ? {} : { contextUsage }),
  };
}

export interface TerminateBox {
  current?: (error: Error) => void;
}

/** Module-scope exit subscription so V8 never retains createAgentSessionRuntime's closure context. */
export function bindRuntimeExit(exited: Promise<unknown>, box: TerminateBox): void {
  observe(
    exited.then(
      () => box.current?.(new Error('The session runtime exited')),
      (error: unknown) => box.current?.(error instanceof Error ? error : new Error(String(error))),
    ),
  );
}

export interface AliveBox {
  alive?: PoMutableLive<boolean>;
}

/** Module-scope exit subscription so V8 never retains SessionCore or mirror subscription contexts. */
export function bindAliveExit(exited: Promise<unknown> | undefined, box: AliveBox): void {
  if (exited === undefined) return;
  const markDead = (): void => {
    box.alive?.replace(false);
  };
  void exited.then(markDead, markDead);
}

export interface AgentSessionRuntimeOptions {
  runtime: DirectHarnessRuntime;
  sessionId: string;
  sessionName: string;
  cwd: string;
  telemetry?: ServerTelemetry;
  /** Subscribes to the combined harness and headless presentation projection. */
  onPresentationFrame?: (listener: (frame: DirectHarnessFrame) => void) => () => void;
  /** Delivers one answered extension UI request to the session-scoped headless host. */
  respondToExtensionUi?: (frame: DirectHarnessFrame) => boolean;
  /** Stop all (D1): cancel detached background work after the active run is aborted. */
  onStopAll?: () => void | Promise<void>;
  readThreadTranscript?: (
    threadId: string,
    request: TranscriptPageRequest,
    context: Context,
  ) => Promise<TranscriptPage>;
  /** Receives the device zone a client sent with a message. Invalid names never reach it. */
  onDeviceTimeZone?: (timeZone: string) => void;
  /** Receives the canonical language tag a client sent with a message. Malformed tags never reach it. */
  onDeviceLocale?: (locale: string) => void;
  /** Receives the colour scheme a client sent with a message. Anything but light or dark never reaches it. */
  onDeviceColorScheme?: (scheme: PersonColorScheme) => void;
  /** Session-owned translation for journaled human notices, never model text. */
  translate?: (key: string, fallback: string) => string;
}

export interface AgentSessionRuntime extends SessionService {
  readonly state: PoMutableLive<SessionServiceState>;
  readGroupedTranscriptPage(args: GroupedTranscriptPageRequest, context: Context): Promise<GroupedTranscriptPage>;
  readTranscriptItems(args: TranscriptItemsRequest, context: Context): Promise<TranscriptItemsPage>;
  readActivityRun(args: ActivityRunRequest, context: Context): Promise<ActivityRunPage>;
  /** `clientMetadata` names the sending device, passed to a slash command the prompt dispatches. */
  prompt(
    text: string | PromptArgs,
    context: Context,
    clientMetadata?: PoClientMetadata,
    actor?: HumanActor,
    mediaRegistration?: PoHubMediaRegistration,
    receipt?: PromptReceiptRequest,
  ): Promise<void>;
  steer(text: string | SessionMessageArgs, context: Context, actor?: HumanActor): Promise<void>;
  followUp(args: SessionMessageArgs, context: Context, actor?: HumanActor): Promise<void>;
  enqueueAutomatic(args: SessionMessageArgs, context: Context, actor?: HumanActor): Promise<{ id: string }>;
  resumeQueue(context: Context, actor?: HumanActor): Promise<void>;
  submitDelivery(
    request: SessionDeliverySubmitRequest,
    actorKey: string,
    context: Context,
    actor?: HumanActor,
  ): Promise<SessionDeliverySubmitResponse>;
  lookupPromptReceipt?(
    clientRequestId: string,
    actorKey: string,
    context: Context,
  ): ReturnType<NonNullable<DirectHarnessRuntime['lookupPromptReceipt']>>;
  lookupDeliveryReceipt(
    request: SessionDeliveryLookupRequest,
    actorKey: string,
    context: Context,
  ): Promise<SessionDeliveryLookupResponse>;
  initialize(): Promise<void>;
  dispose(): Promise<void>;
}

/** Preserve legacy actor-less calls while carrying the displayed settings on negotiated messages. */
export function interactiveSender(
  actor?: HumanActor,
  revisions?: Record<string, number>,
): [HumanActor?, Record<string, number>?] {
  return revisions ? [actor, revisions] : actor ? [actor] : [];
}
