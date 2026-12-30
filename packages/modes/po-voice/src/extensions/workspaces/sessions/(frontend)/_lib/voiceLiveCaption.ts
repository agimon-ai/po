import type { LiveVoiceState } from '../../../../../types/realtime';

export const LIVE_CAPTION_MAX_CHARACTERS = 240;

export type LiveDelegationPhase = LiveVoiceState['delegation'];

/** Ephemeral, owner-scoped Live caption and delegation projection. Never persist. */
export interface VoiceLiveCaptionState {
  /** Null identifies the host-global live companion until an owning session is known. */
  ownerSessionId: string | null;
  caption?: string;
  speaker?: 'user' | 'assistant';
  delegation: LiveDelegationPhase;
}

/** Collapse whitespace and bound a finalized caption without exposing unbounded speech. */
export function boundLiveCaption(text: string | undefined, maxChars = LIVE_CAPTION_MAX_CHARACTERS): string | undefined {
  if (typeof text !== 'string') return undefined;
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (normalized === '') return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Only an acknowledged local route may read a caption; another session always sees undefined. */
export function selectVoiceLiveCaption(
  viewedSessionId: string | null,
  routeOwnerSessionId: string | null,
  state: VoiceLiveCaptionState | undefined,
): VoiceLiveCaptionState | undefined {
  if (viewedSessionId === null || state === undefined) return undefined;
  if (state.ownerSessionId === viewedSessionId) return state;
  if (state.ownerSessionId === null && routeOwnerSessionId === viewedSessionId) {
    return { ...state, ownerSessionId: viewedSessionId };
  }
  return undefined;
}

/** Fold relayed Quicksilver events into a bounded, ephemeral caption/delegation state. */
export function applyRealtimeCaptionEvent(
  raw: string,
  ownerSessionId: string | null,
  current: VoiceLiveCaptionState | undefined,
): VoiceLiveCaptionState | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return current;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return current;
  const event = parsed as Record<string, unknown>;
  const type = event.type;
  const base =
    current !== undefined && (current.ownerSessionId === ownerSessionId || current.ownerSessionId === null)
      ? current
      : undefined;
  if (type === 'session.started') {
    return { ownerSessionId, delegation: 'idle' };
  }
  if (type === 'delegation.created') {
    const item = event.item;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return current;
    const record = item as Record<string, unknown>;
    if (record.type !== 'delegation' || record.target !== 'client') return current;
    return {
      ownerSessionId,
      ...(base?.caption === undefined ? {} : { caption: base.caption }),
      ...(base?.speaker === undefined ? {} : { speaker: base.speaker }),
      delegation: 'awaiting-transcript',
    };
  }
  if (type === 'turn.done') {
    const turn = event.turn;
    if (typeof turn !== 'object' || turn === null || Array.isArray(turn)) return current;
    const record = turn as Record<string, unknown>;
    const role = record.role;
    if (role !== 'user' && role !== 'assistant') return current;
    const caption = boundLiveCaption(typeof record.transcript === 'string' ? record.transcript : undefined);
    if (caption === undefined) return current;
    return {
      ownerSessionId,
      caption,
      speaker: role,
      delegation: base?.delegation ?? 'idle',
    };
  }
  if (type === 'error') {
    return {
      ownerSessionId,
      ...(base?.caption === undefined ? {} : { caption: base.caption }),
      ...(base?.speaker === undefined ? {} : { speaker: base.speaker }),
      delegation: 'failed',
    };
  }
  return current;
}

function extractAppendText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let text = '';
  for (const entry of content) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const part = entry as Record<string, unknown>;
    if (part.type === 'input_text' && typeof part.text === 'string') text += part.text;
  }
  return text === '' ? undefined : text;
}

/**
 * Fold a host-fenced `delegation.context.append` message into the ephemeral delegation phase.
 * Kept separate from inbound provider events so untrusted peer frames cannot forge completion.
 */
export function applyRealtimeDelegationMessage(
  raw: string,
  ownerSessionId: string | null,
  current: VoiceLiveCaptionState | undefined,
): VoiceLiveCaptionState | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return current;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return current;
  const event = parsed as Record<string, unknown>;
  if (event.type !== 'delegation.context.append') return current;
  const channel = event.channel;
  if (channel !== 'commentary' && channel !== 'speakable') return current;
  const text = extractAppendText(event.content);
  if (text === undefined) return current;

  const base =
    current !== undefined && (current.ownerSessionId === ownerSessionId || current.ownerSessionId === null)
      ? current
      : undefined;

  const isStopped = text.startsWith('[BACKEND] Pi stopped without a final text response.');
  const isFinalResult =
    text.startsWith('[BACKEND] Pi final response (') || text.startsWith('[BACKEND] Feedback outcome (quoted data): ');
  let delegation: LiveDelegationPhase | undefined;
  if (channel === 'speakable') {
    delegation = isStopped ? 'failed' : 'completed';
  } else if (isStopped) {
    delegation = 'failed';
  } else if (isFinalResult) {
    delegation = 'completed';
  } else if (text === 'submitted' || text.startsWith('[BACKEND] Pi is still working.')) {
    delegation = 'working';
  } else if (text === 'buffered') {
    delegation = 'admitting';
  } else if (text === 'rejected' || text === 'too_long' || text.startsWith('too_long:')) {
    delegation = 'rejected';
  } else if (text === 'busy' || text === 'uncertain') {
    delegation = 'failed';
  }

  if (delegation === undefined) return current;
  return {
    ownerSessionId,
    ...(base?.caption === undefined ? {} : { caption: base.caption }),
    ...(base?.speaker === undefined ? {} : { speaker: base.speaker }),
    delegation,
  };
}
