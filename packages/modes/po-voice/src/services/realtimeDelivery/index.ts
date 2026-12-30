import { MAX_SAID_BYTES } from '../../constants/voice';
import {
  REALTIME_LIMITS,
  type RealtimeDeliveryDecision,
  type RealtimeDeliveryOutcome,
  type RealtimeDeliveryRetireReason,
  type RealtimeEvent,
  type VoiceLine,
} from '../../types/realtime';
import { normalizeEchoText } from '../semanticEcho';

export interface RealtimeDeliveryOptions {
  activationId: string;
  isOwned(activationId: string): boolean;
  isBusy(): boolean;
  isBlocked(): boolean;
  send(text: string, intent: 'immediate' | 'follow-up'): void | Promise<void>;
  /** Global delivery identifies the source request before it can reach another Pi agent. */
  sendRequest?(
    requestId: string,
    transcript: string,
    intent: 'immediate' | 'follow-up',
    /** The person's finalized words since the last dispatch, oldest first. */
    said: readonly string[],
    /** Both speakers' finished lines since the last admitted request, oldest first. */
    conversation: readonly VoiceLine[],
    /** The turn all of `said` came from. Absent when the words were matched without one. */
    turnId?: string,
  ): Promise<RealtimeDeliveryOutcome>;
  /** Only set when sendRequest checks every provider ID against durable receipts. */
  durableReplay?: boolean;
  /** Delivery trace for diagnosing request and transcript pairing. */
  log?(event: string, attributes: Record<string, unknown>): void;
  /** Optional opaque UUID mapper shared with the controller/companion boundary. */
  requestCorrelationId?(requestId: string): string;
}

const encoder = new TextEncoder();

export interface RealtimeDeliveryRequest {
  requestId: string;
  text: string;
  turnId?: string;
}

interface RetainedDelivery {
  text: string;
  outcome: RealtimeDeliveryOutcome;
}

interface CorrelatedTranscript {
  lines: string[];
  bytes: number;
  overflowed: boolean;
}

function validIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= REALTIME_LIMITS.identifierCharacters;
}

function validText(value: string): boolean {
  return value.trim().length > 0 && value.length <= REALTIME_LIMITS.textCharacters;
}

/**
 * Bridges one realtime activation to Pi user-message delivery. A source-backed delegation is
 * dispatchable only after the person said something, but the companion's self-contained request
 * is the text sent to Pi. Every finalized user transcript since the last dispatch travels with it,
 * so the agent can check the request against the person's exact words.
 */
export class RealtimeDelivery {
  private readonly retained = new Map<string, RetainedDelivery>();
  private readonly requestCorrelationIds = new Map<string, string>();
  private readonly correlatedTranscripts = new Map<string, CorrelatedTranscript>();
  private readonly activationCorrelationId = crypto.randomUUID();
  private pending: RealtimeDeliveryRequest | undefined;
  private said: string[] = [];
  private saidBytes = 0;
  /** Set once the words since the last dispatch passed MAX_SAID_BYTES; that request is refused whole. */
  private overflowed = false;
  /** Finalized user lines that arrived without a turnId, kept separate so explicit mismatched turnIds never leak. */
  private uncorrelatedSaid: string[] = [];
  private uncorrelatedSaidBytes = 0;
  private uncorrelatedOverflowed = false;
  /** The person started a sentence whose finished words have not arrived. */
  private speaking = false;
  /** The voice replied after the last finished words, so a new request is about something said since. */
  private answered = false;
  /** The last request that was passed on, in the words of the voice and of the person. New speech clears it. */
  private passed: readonly string[] = [];
  private routeRevision = 0;
  private dispatching = false;
  /** Bounded by MAX_SAID_BYTES, oldest lines dropped first. */
  private conversation: VoiceLine[] = [];

  public pendingState(): 'idle' | 'awaiting_transcript' | 'dispatching' {
    if (this.dispatching) return 'dispatching';
    if (this.pending) return 'awaiting_transcript';
    return 'idle';
  }
  public constructor(private readonly options: RealtimeDeliveryOptions) {}

  public observe(event: RealtimeEvent): void {
    if (!this.options.isOwned(this.options.activationId)) return;
    if (event.type === 'transcript' && event.role === 'assistant' && event.complete && validText(event.text)) {
      this.remember([{ speaker: 'voice', text: event.text }]);
      this.answered = true;
      return;
    }
    if (event.type === 'transcript' && event.role === 'user') {
      this.speaking = !event.complete;
      this.passed = [];
      if (event.complete) this.answered = false;
    }
    if (event.type === 'transcript' && event.role === 'user' && event.complete && validText(event.text)) {
      this.remember([{ speaker: 'person', text: event.text }]);
      const bytes = encoder.encode(event.text).byteLength;
      if (event.turnId) {
        const entry = this.correlatedTranscripts.get(event.turnId) ?? { lines: [], bytes: 0, overflowed: false };
        if (entry.overflowed || entry.bytes + bytes > MAX_SAID_BYTES) {
          entry.overflowed = true;
          this.setCorrelatedTranscript(event.turnId, entry);
          this.log('voice.live.transcript.too_long', {
            ...(this.pending ? { request_correlation_id: this.correlationFor(this.pending.requestId) } : {}),
            byte_count: bytes,
            line_count: entry.lines.length,
            has_pending: this.pending !== undefined,
            reason: 'overflow',
          });
          return;
        }
        entry.lines.push(event.text);
        entry.bytes += bytes;
        this.setCorrelatedTranscript(event.turnId, entry);
      } else {
        if (this.uncorrelatedOverflowed || this.uncorrelatedSaidBytes + bytes > MAX_SAID_BYTES) {
          this.uncorrelatedOverflowed = true;
        } else {
          this.uncorrelatedSaid.push(event.text);
          this.uncorrelatedSaidBytes += bytes;
        }
      }
      if (this.overflowed || this.saidBytes + bytes > MAX_SAID_BYTES) {
        this.overflowed = true;
        this.log('voice.live.transcript.too_long', {
          byte_count: bytes,
          line_count: this.said.length,
          has_pending: this.pending !== undefined,
          has_turn_id: event.turnId !== undefined,
          reason: 'overflow',
        });
        return;
      }
      this.said.push(event.text);
      this.saidBytes += bytes;
      this.log('voice.live.transcript.observed', {
        ...(this.pending ? { request_correlation_id: this.correlationFor(this.pending.requestId) } : {}),
        byte_count: bytes,
        line_count: this.said.length,
        has_pending: this.pending !== undefined,
        has_turn_id: event.turnId !== undefined,
      });
      return;
    }
    if (event.type !== 'request' || !validIdentifier(event.requestId) || !validText(event.text)) return;

    const retained = this.retained.get(event.requestId);
    if (
      retained ||
      this.pending ||
      (!this.options.durableReplay && this.retained.size >= REALTIME_LIMITS.retainedRequests)
    ) {
      this.log('voice.live.request.ignored', {
        request_correlation_id: this.correlationFor(event.requestId),
        byte_count: encoder.encode(event.text).byteLength,
        reason: retained ? 'duplicate' : this.pending ? 'pending' : 'budget',
      });
      return;
    }
    this.pending = {
      requestId: event.requestId,
      text: event.text,
      ...(event.turnId ? { turnId: event.turnId } : {}),
    };
    this.log('voice.live.request.observed', {
      request_correlation_id: this.correlationFor(event.requestId),
      byte_count: encoder.encode(event.text).byteLength,
      line_count: event.turnId ? (this.correlatedTranscripts.get(event.turnId)?.lines.length ?? 0) : this.said.length,
      has_pending: true,
      has_turn_id: event.turnId !== undefined,
      correlated_count: this.correlatedTranscripts.size,
      uncorrelated_count: this.uncorrelatedSaid.length,
    });
  }

  public submit(request: RealtimeDeliveryRequest): RealtimeDeliveryOutcome | Promise<RealtimeDeliveryOutcome> {
    const result = this.submitDetailed(request);
    return result instanceof Promise ? result.then((decision) => decision.outcome) : result.outcome;
  }

  /** The person finished speaking since the last dispatch, whether or not the turn IDs match. */
  public hasUserSpeech(): boolean {
    return this.said.length > 0 || this.overflowed;
  }

  /** Finished words for the current sentence are still on their way. */
  public isUserSpeaking(): boolean {
    return this.speaking;
  }

  /** The voice sends the last request again, whole or in part, and the person said nothing since. */
  public repeats(text: string): boolean {
    const words = normalizeEchoText(text);
    return !!words && this.passed.some((line) => ` ${normalizeEchoText(line)} `.includes(` ${words} `));
  }

  /**
   * `acceptUnmatchedTurn` is for a caller that already waited for the matching turn: provider turn IDs may never
   * match, so the request then goes with every line said since the last dispatch. It never goes without speech.
   */
  public submitDetailed(
    request: RealtimeDeliveryRequest,
    acceptUnmatchedTurn = false,
  ): RealtimeDeliveryDecision | Promise<RealtimeDeliveryDecision> {
    const owned = this.options.isOwned(this.options.activationId);
    if (!owned) return { outcome: 'rejected', reason: 'unowned', retryable: false };
    if (!validIdentifier(request.requestId) || !validText(request.text)) {
      return { outcome: 'rejected', reason: 'invalid', retryable: false };
    }

    const retained = this.retained.get(request.requestId);
    if (retained) {
      return retained.text === request.text
        ? { outcome: retained.outcome, reason: 'duplicate', retryable: false }
        : { outcome: 'rejected', reason: 'mismatch', retryable: false };
    }

    const pending = this.pending;
    if (!pending) return { outcome: 'rejected', reason: 'invalid', retryable: false };
    if (pending.requestId !== request.requestId) {
      return { outcome: 'busy', reason: 'pending', retryable: true };
    }
    if (pending.text !== request.text) {
      return { outcome: 'rejected', reason: 'mismatch', retryable: false };
    }

    // The service often asks for work before it finishes that sentence's transcript. The words already here then belong
    // to an earlier sentence, and sending them would leave every later request one sentence behind.
    const earlierWords = !acceptUnmatchedTurn && (this.speaking || this.answered);
    let said: string[];
    let overflowed: boolean;
    let fallback: 'uncorrelated_transcript' | 'unmatched_turn' | undefined;
    if (pending.turnId) {
      const correlated = this.correlatedTranscripts.get(pending.turnId);
      if (correlated && (correlated.lines.length > 0 || correlated.overflowed)) {
        if (!this.options.durableReplay && this.retained.size >= REALTIME_LIMITS.retainedRequests) {
          return { outcome: 'rejected', reason: 'budget', retryable: false };
        }
        said = correlated.lines;
        overflowed = correlated.overflowed;
        this.correlatedTranscripts.delete(pending.turnId);
        this.clearSaid();
      } else if (
        !earlierWords &&
        this.correlatedTranscripts.size === 0 &&
        (this.uncorrelatedSaid.length > 0 || this.uncorrelatedOverflowed)
      ) {
        // Provider emitted turnId on delegation.created but omitted turn_id on user turn.done.
        // Only fall back when no explicit correlated turnIds exist, preserving cross-turn isolation.
        if (!this.options.durableReplay && this.retained.size >= REALTIME_LIMITS.retainedRequests) {
          return { outcome: 'rejected', reason: 'budget', retryable: false };
        }
        said = this.uncorrelatedSaid;
        overflowed = this.uncorrelatedOverflowed;
        fallback = 'uncorrelated_transcript';
        this.clearSaid();
      } else if (acceptUnmatchedTurn && this.hasUserSpeech()) {
        if (!this.options.durableReplay && this.retained.size >= REALTIME_LIMITS.retainedRequests) {
          return { outcome: 'rejected', reason: 'budget', retryable: false };
        }
        said = this.said;
        this.correlatedTranscripts.clear();
        overflowed = this.overflowed;
        fallback = 'unmatched_turn';
        this.clearSaid();
      } else {
        return { outcome: 'busy', reason: 'awaiting_transcript', retryable: true };
      }
    } else {
      if (earlierWords || (this.said.length === 0 && !this.overflowed)) {
        return { outcome: 'busy', reason: 'awaiting_transcript', retryable: true };
      }
      if (!this.options.durableReplay && this.retained.size >= REALTIME_LIMITS.retainedRequests) {
        return { outcome: 'rejected', reason: 'budget', retryable: false };
      }
      said = this.said;
      this.correlatedTranscripts.clear();
      overflowed = this.overflowed;
      this.clearSaid();
    }

    if (overflowed) {
      this.pending = undefined;
      this.retain(request, 'too_long');
      return { outcome: 'too_long', reason: 'overflow', retryable: false };
    }
    if (this.dispatching) {
      this.retain(request, 'busy');
      this.pending = undefined;
      return { outcome: 'busy', reason: 'dispatching', retryable: true };
    }

    if (this.options.isBlocked()) {
      this.pending = undefined;
      this.retain(request, 'rejected');
      this.log('voice.live.request.rejected', {
        request_correlation_id: this.correlationFor(request.requestId),
        reason: 'blocked',
      });
      return { outcome: 'rejected', reason: 'blocked', retryable: false };
    }

    const turnId = fallback ? undefined : pending.turnId;
    this.pending = undefined;
    this.dispatching = true;
    // Frozen per request: speech arriving during admission stays for the next one.
    const routeRevision = this.routeRevision;
    const conversation = this.conversation;
    this.conversation = [];
    this.log('voice.live.request.dispatched', {
      request_correlation_id: this.correlationFor(request.requestId),
      byte_count: encoder.encode(request.text).byteLength,
      line_count: said.length,
      ...(fallback ? { fallback } : {}),
    });
    const pass = (result: RealtimeDeliveryOutcome): void => {
      if (result === 'submitted' || result === 'buffered' || result === 'uncertain')
        this.passed = [request.text, ...said];
    };
    let outcome: RealtimeDeliveryOutcome;
    let asynchronous = false;
    try {
      const admission = this.options.sendRequest
        ? this.options.sendRequest(
            request.requestId,
            request.text,
            'immediate',
            said,
            conversation,
            ...(turnId ? [turnId] : []),
          )
        : this.options.send(request.text, 'immediate');
      if (admission) {
        asynchronous = true;
        return admission
          .then(
            (value): RealtimeDeliveryDecision => {
              if (routeRevision !== this.routeRevision) {
                return { outcome: 'uncertain', reason: 'stale_route', retryable: false };
              }
              const resolved = this.options.isOwned(this.options.activationId) ? (value ?? 'submitted') : 'uncertain';
              // An uncertain admission may already own these lines. Never attach them twice.
              if (resolved === 'rejected') this.restore(conversation, routeRevision);
              pass(resolved);
              this.retain(request, resolved);
              return {
                outcome: resolved,
                ...(this.options.isOwned(this.options.activationId) ? {} : { reason: 'unowned' as const }),
                retryable: false,
              };
            },
            (): RealtimeDeliveryDecision => {
              if (routeRevision !== this.routeRevision) {
                return { outcome: 'uncertain', reason: 'stale_route', retryable: false };
              }
              this.retain(request, 'uncertain');
              return { outcome: 'uncertain', retryable: false };
            },
          )
          .finally(() => {
            if (routeRevision === this.routeRevision) this.dispatching = false;
          });
      }
      outcome = this.options.isOwned(this.options.activationId) ? 'submitted' : 'uncertain';
    } catch {
      // Raw exception messages may carry transcripts or secrets; record only the allowlisted token.
      outcome = 'uncertain';
      this.retain(request, outcome, 'error');
      return { outcome, retryable: false };
    } finally {
      if (!asynchronous) this.dispatching = false;
    }
    pass(outcome);
    this.retain(request, outcome);
    return { outcome, retryable: false };
  }

  public retire(
    request: RealtimeDeliveryRequest,
    reason: RealtimeDeliveryRetireReason = 'timeout',
  ): RealtimeDeliveryOutcome {
    const pending = this.pending;
    if (!pending || pending.requestId !== request.requestId || pending.text !== request.text) return 'rejected';
    const hadTurnId = pending.turnId !== undefined;
    const correlatedCount = this.correlatedTranscripts.size;
    const uncorrelatedCount = this.uncorrelatedSaid.length;
    const saidCount = this.said.length;
    this.pending = undefined;
    if (pending.turnId) {
      this.correlatedTranscripts.delete(pending.turnId);
    }
    this.clearSaid();
    this.log('voice.live.request.retired', {
      request_correlation_id: this.correlationFor(request.requestId),
      reason,
      has_turn_id: hadTurnId,
      correlated_count: correlatedCount,
      uncorrelated_count: uncorrelatedCount,
      said_count: saidCount,
    });
    this.retain(request, 'rejected');
    return 'rejected';
  }

  public resetForRouteHandoff(): void {
    this.routeRevision++;
    this.speaking = false;
    this.answered = false;
    this.dispatching = false;
    this.passed = [];
    this.retained.clear();
    this.requestCorrelationIds.clear();
    this.correlatedTranscripts.clear();
    this.clearConversation();
    this.clearSaid();
    this.pending = undefined;
  }

  private setCorrelatedTranscript(turnId: string, entry: CorrelatedTranscript): void {
    this.correlatedTranscripts.set(turnId, entry);
    if (this.correlatedTranscripts.size > REALTIME_LIMITS.retainedRequests) {
      const oldest = this.correlatedTranscripts.keys().next().value;
      if (oldest !== undefined) this.correlatedTranscripts.delete(oldest);
    }
  }

  /** A committed move to another session starts its conversation fresh. */
  public clearConversation(): void {
    this.conversation = [];
  }

  private clearSaid(): void {
    this.said = [];
    this.saidBytes = 0;
    this.overflowed = false;
    this.uncorrelatedSaid = [];
    this.uncorrelatedSaidBytes = 0;
    this.uncorrelatedOverflowed = false;
  }

  /** A request that did not land keeps its conversation for the next one. */
  private restore(lines: readonly VoiceLine[], routeRevision: number): void {
    if (routeRevision !== this.routeRevision) return;
    const later = this.conversation;
    this.conversation = [];
    this.remember([...lines, ...later]);
  }

  private remember(lines: readonly VoiceLine[]): void {
    this.conversation.push(...lines);
    let bytes = 0;
    for (const line of this.conversation) bytes += new TextEncoder().encode(line.text).byteLength;
    while (bytes > MAX_SAID_BYTES && this.conversation.length > 0)
      bytes -= new TextEncoder().encode(this.conversation.shift()!.text).byteLength;
  }

  private correlationFor(requestId: string): string {
    if (this.options.requestCorrelationId) return this.options.requestCorrelationId(requestId);
    let id = this.requestCorrelationIds.get(requestId);
    if (!id) {
      id = crypto.randomUUID();
      this.requestCorrelationIds.set(requestId, id);
    }
    return id;
  }

  private log(event: string, attributes: Record<string, unknown>): void {
    if (!this.options.log) return;
    const bounded: Record<string, unknown> = {
      owner: 'realtimeDelivery',
      activation_correlation_id: this.activationCorrelationId,
      ...attributes,
    };
    try {
      this.options.log(event, bounded);
    } catch {
      // Diagnostics never affect delivery.
    }
  }

  private retain(request: RealtimeDeliveryRequest, outcome: RealtimeDeliveryOutcome, reason?: 'error'): void {
    this.retained.set(request.requestId, { text: request.text, outcome });
    this.log('voice.live.request.outcome', {
      request_correlation_id: this.correlationFor(request.requestId),
      outcome,
      ...(reason ? { reason } : {}),
    });
    if (this.options.durableReplay && this.retained.size > REALTIME_LIMITS.retainedRequests) {
      const oldest = this.retained.keys().next().value;
      if (oldest !== undefined) {
        this.retained.delete(oldest);
        this.requestCorrelationIds.delete(oldest);
      }
    }
  }
}
