/**
 * One short line a session's extension publishes about work it runs for that
 * session, such as a background job. The host shows it on the session's rail
 * card but never interprets it.
 */
export type PoSessionActivityTone = 'running' | 'paused' | 'waiting' | 'failed';

export interface PoSessionActivity {
  readonly label: string;
  /** The work needs the reader: the rail marks the card the way it marks a pending question. */
  readonly attention?: boolean;
  /** ISO 8601 start of the work; the rail appends the elapsed time. */
  readonly since?: string;
  /** Semantic tone for rail/card indicators without overloading attention or running flags. */
  readonly tone?: PoSessionActivityTone;
}

/** A workflow run a session owns or launched that is unfinished; the rail lists it under the session. */
export interface PoSessionWorkflow {
  readonly runId: string;
  readonly name: string;
  readonly state: 'running' | 'paused' | 'waiting';
  /** The job it is on. */
  readonly job?: string;
}

/** Authoritative Voice presence on a session card; independent from activity, running, and phase. */
export type PoSessionVoicePresenceMode = 'live' | 'daily';
export type PoSessionVoicePresenceState = 'connecting' | 'active' | 'muted';

export interface PoSessionVoicePresence {
  readonly mode: PoSessionVoicePresenceMode;
  readonly state: PoSessionVoicePresenceState;
}

/** Who an assistant is, as the host records it. Absent for an ordinary session and on older hosts. */
export interface PoSessionIdentity {
  /** The persona name a coordinator was given. Used when its profile has no display name. */
  readonly personaName?: string;
  /** The org chart position this session fills now. */
  readonly position?: { readonly id: string; readonly title: string };
}
