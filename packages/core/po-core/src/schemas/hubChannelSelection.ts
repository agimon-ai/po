import type { PoApprovalPrompt } from './approval';
import type { PoNotificationEntryData, PoNotificationRequest } from './notification';

/** Compact host-wide session attention, published over the existing direct event bus. */
export const PO_SESSION_ATTENTION_EVENT = 'po.session.attention';
/** Caller-authored attention entries, consumed live without replaying historical notices. */
export const PO_SESSION_NOTIFICATION_EVENT = 'po.session.notification';

/** Current named-group membership for a registered session. */
export const PO_SESSION_GROUPS_EVENT = 'po.session.groups';

export interface PoSessionGroups {
  readonly name: string;
  readonly groups: readonly string[];
}
export interface PoSessionNotification {
  readonly entryId: string;
  readonly data: PoNotificationEntryData;
  /** Server-local live delivery copy; absent from journal data and client frames. */
  readonly localization?: PoNotificationRequest['localization'];
}

export interface PoSessionAttention {
  readonly name?: string;
  readonly parentSessionId?: string;
  readonly phase: 'idle' | 'turn' | 'compaction' | 'retry';
  readonly awaitingInput: boolean;
  readonly settledAt?: string;
  /** Identifies the current settled run for live inferred-idle notices. */
  readonly idleEpoch?: string;
  readonly dialog?: {
    readonly id: string;
    readonly title: string;
    readonly message?: string;
    readonly purpose?: 'feedback';
    /** Present only on an approval dialog: the bounded card text, never the call's arguments. */
    readonly approval?: PoApprovalPrompt;
  };
}

export interface PoHubChannelFrame {
  type: string;
  sessionId: string;
  payload: unknown;
}

/** Same-process lifecycle bus shared by a host's session APIs and hub channels. */
export interface PoDirectEventSubscriptionOptions {
  /** Replay the most recent value published for this frame and session, when one exists. */
  readonly replayLatest?: boolean;
}

export interface PoDirectEventBus {
  /** Use retain: false for ephemeral events that must never be replayed. */
  publish(frameType: string, sessionId: string, payload: unknown, options?: { readonly retain?: boolean }): void;
  subscribe(
    frameType: string,
    sessionId: string,
    listener: (payload: unknown) => void,
    options?: PoDirectEventSubscriptionOptions,
  ): () => void;
  /** Drop retained state for a session after its lifecycle ends. */
  clearSession?(sessionId: string): void;
  close(): void;
}

/**
 * The extension-agnostic baseline every surface gets for one session, computed once by the
 * session host. Extensions build on it instead of re-deriving roots and relations from cwd.
 */
export interface PoSessionContext {
  readonly sessionId: string;
  /** Persisted workspace id, shared by every session and member checkout of the workspace. */
  readonly workspaceId: string;
  /** The admitted workspace root. It owns configuration, composition and settings. */
  readonly workspaceRoot: string;
  /**
   * The checkout the session executes in. Equals workspaceRoot unless the session runs in a
   * member checkout, such as a worktree, which may live outside the workspace folder.
   */
  readonly checkoutRoot: string;
  readonly cwd: string;
  readonly parentSessionId?: string;
  /** The spawner's label for the session. Approval policy never interprets it. */
  readonly provenance?: string;
  /** Host-set presence. Absent means interactive; tool input cannot set it. */
  readonly interaction?: 'interactive' | 'unattended';
}

export interface PoHubSessionScope {
  sessionId: string;
  /** The session's display name, when the host has one. */
  name?: string;
  /** An assistant's name and position, for cards that say who is asking. Absent for an ordinary session. */
  assistantLabel?: string;
  workspaceId?: string;
  parentSessionId?: string;
  cwd: string;
  /** Environment admitted for this session, when supplied by the host. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** The session's baseline context, when its host knows its workspace. */
  sessionContext?: PoSessionContext;
  /** Host-owned bot marker, read live from the host. Absent for an ordinary session. */
  bot?: PoSessionAssistant;
}

export interface PoHubReservedWorktreeRequest {
  readonly reservationId: string;
  readonly parentSessionId: string;
  readonly signal?: AbortSignal;
}

export type PoHubReservedWorktreeProvisioner = (request: PoHubReservedWorktreeRequest) => Promise<PoHubSessionScope>;

/** Selection axes a caller pins for a new session instead of the workspace defaults. */
export interface PoHubSessionSelection {
  readonly preset?: string;
  readonly modes?: readonly string[];
  /**
   * A name pins that profile. `null` pins "no profile", which a workspace default must not replace;
   * leaving it out lets defaults apply.
   */
  readonly profile?: string | null;
  /** An empty list starts the session with no domains. */
  readonly domains?: readonly string[];
}

/** The longest profile name a launch request may pin. */
export const MAX_LAUNCH_PROFILE_NAME_LENGTH = 200;

const LAST_CONTROL_CODE = 0x1f;
const DELETE_CODE = 0x7f;

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= LAST_CONTROL_CODE || code === DELETE_CODE) return true;
  }
  return false;
}

/**
 * Validates the profile choice a launcher sends with a create request: only `profile` is accepted, as a
 * name or `null`. An empty object means nothing was chosen. Whether the profile exists is not checked here;
 * the session resolves it and warns once if it cannot be found.
 */
export function parseLaunchSelection(value: unknown): { selection?: PoHubSessionSelection } | { error: string } {
  const invalid = { error: 'A session selection accepts only a profile name, or null for no profile.' };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'profile')) return invalid;
  if (!('profile' in record)) return {};
  const { profile } = record;
  if (profile === null) return { selection: { profile: null } };
  if (typeof profile !== 'string') return invalid;
  const name = profile.trim();
  // A leading dash would read as a flag where the name becomes a harness argument.
  if (name === '' || name.length > MAX_LAUNCH_PROFILE_NAME_LENGTH || name.startsWith('-') || hasControlCharacter(name))
    return invalid;
  return { selection: { profile: name } };
}

/**
 * Provenance of a session a workflow step opened.
 *
 * The step's conversation belongs to the workflow that ran it and is read in
 * that workflow's view, so the session rail leaves such sessions out.
 */
export const WORKFLOW_STEP_SESSION_PROVENANCE = 'workflow';

/** Which run and job a workflow step session works on, so a list can group a run's steps. Display facts, never authority. */
export interface PoSessionWorkflowStep {
  readonly runId: string;
  /** The workflow's display name. */
  readonly workflow: string;
  readonly job: string;
  readonly step: string;
  /** The job that spawned this one. Absent for a job of the workflow itself. */
  readonly parentJob?: string;
}

/** Reads a stored or received step. Anything incomplete is none, which lists the session on its own. */
export function parsePoSessionWorkflowStep(value: unknown): PoSessionWorkflowStep | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { runId, workflow, job, step, parentJob } = value as Record<string, unknown>;
  if (typeof runId !== 'string' || runId === '' || typeof workflow !== 'string' || workflow === '') return undefined;
  if (typeof job !== 'string' || typeof step !== 'string') return undefined;
  return {
    runId,
    workflow,
    job,
    step,
    ...(typeof parentJob === 'string' && parentJob !== '' ? { parentJob } : {}),
  };
}

/**
 * Provenance of a session opened to launch workflows for its parent.
 *
 * It picks and starts work, then closes; the runs it started belong to its
 * parent. Like a detached helper, it takes no row in the session rail.
 */
export const WORKFLOW_DISPATCHER_SESSION_PROVENANCE = 'workflow-dispatcher';

/** Provenance of a conversation an external MCP client opened and drives. */
export const REMOTE_CONVERSATION_SESSION_PROVENANCE = 'remote-conversation';

/** Provenance of the host-wide Voice conversation that relays between the person and other sessions. */
export const VOICE_ORCHESTRATOR_SESSION_PROVENANCE = 'voice-orchestrator';

/**
 * Provenance of a coordinator: it may message every session in its workspace, and the home coordinator
 * may also message every coordinator and sessions in workspaces without one. Reserved for the host; public create paths refuse it.
 */
export const COORDINATOR_SESSION_PROVENANCE = 'coordinator';

/**
 * Host-owned marker of a trusted assistant, kept apart from `sessionProvenance` so a session can be both an assistant
 * and a coordinator. An empty object is an assistant with no period override. Only the person's assistant creation or role
 * assignment sets it; no tool, profile
 * or package create path accepts it, and a child or fork never inherits it.
 */
export interface PoSessionAssistant {
  /** Legacy fixed check-in interval and coverage horizon. Defaults to the profile period, or one hour. */
  readonly wakePeriodMs?: number;
  /** Minimum adaptive wake interval override (ms). */
  readonly wakeMinPeriodMs?: number;
  /** Maximum adaptive wake interval override (ms). */
  readonly wakeMaxPeriodMs?: number;
}

export const MIN_ASSISTANT_WAKE_PERIOD_MS = 15 * 60 * 1000;
export const MAX_ASSISTANT_WAKE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ASSISTANT_WAKE_PERIOD_MS = 60 * 60 * 1000;

/** True for an integer number of milliseconds from 15 minutes to 7 days. */
export function isAssistantWakePeriodMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_ASSISTANT_WAKE_PERIOD_MS &&
    value <= MAX_ASSISTANT_WAKE_PERIOD_MS
  );
}

/** Resolved adaptive wake bounds in milliseconds, guaranteeing minPeriodMs <= maxPeriodMs. */
export interface ResolvedWakePeriodBounds {
  readonly minPeriodMs: number;
  readonly maxPeriodMs: number;
}

/** Default minimum wake period: the safety floor or one quarter of max, whichever is larger, capped at max. */
export function defaultWakeMinPeriodMs(maxPeriodMs: number): number {
  return Math.min(maxPeriodMs, Math.max(MIN_ASSISTANT_WAKE_PERIOD_MS, Math.floor(maxPeriodMs / 4)));
}

/** Clamps a valid integer wake suggestion into [minPeriodMs, maxPeriodMs]; missing/invalid values use maxPeriodMs. */
export function clampWakeDelayMs(suggestion: unknown, bounds: ResolvedWakePeriodBounds): number {
  if (typeof suggestion !== 'number' || !Number.isInteger(suggestion)) return bounds.maxPeriodMs;
  return Math.min(bounds.maxPeriodMs, Math.max(bounds.minPeriodMs, suggestion));
}

/**
 * Resolves effective adaptive wake bounds from an optional trusted assistant override and profile wake settings.
 * An explicit legacy period alone stays fixed (min === max === period).
 */
export function resolveWakePeriodBounds(
  assistant: PoSessionAssistant | undefined,
  profileWake?: { readonly periodMs?: number; readonly minPeriodMs?: number; readonly maxPeriodMs?: number },
): ResolvedWakePeriodBounds {
  const hasAssistantRange = assistant?.wakeMinPeriodMs !== undefined || assistant?.wakeMaxPeriodMs !== undefined;
  if (hasAssistantRange) {
    const maxPeriodMs =
      assistant.wakeMaxPeriodMs ??
      assistant.wakePeriodMs ??
      profileWake?.maxPeriodMs ??
      profileWake?.periodMs ??
      DEFAULT_ASSISTANT_WAKE_PERIOD_MS;
    const rawMin =
      assistant.wakeMinPeriodMs ??
      (assistant.wakeMaxPeriodMs !== undefined
        ? defaultWakeMinPeriodMs(maxPeriodMs)
        : assistant.wakePeriodMs !== undefined
          ? maxPeriodMs
          : (profileWake?.minPeriodMs ?? defaultWakeMinPeriodMs(maxPeriodMs)));
    return { minPeriodMs: Math.min(maxPeriodMs, Math.max(MIN_ASSISTANT_WAKE_PERIOD_MS, rawMin)), maxPeriodMs };
  }
  if (assistant?.wakePeriodMs !== undefined) {
    return { minPeriodMs: assistant.wakePeriodMs, maxPeriodMs: assistant.wakePeriodMs };
  }
  const hasProfileRange = profileWake?.minPeriodMs !== undefined || profileWake?.maxPeriodMs !== undefined;
  if (hasProfileRange) {
    const maxPeriodMs = profileWake.maxPeriodMs ?? profileWake.periodMs ?? DEFAULT_ASSISTANT_WAKE_PERIOD_MS;
    const minPeriodMs = Math.min(
      maxPeriodMs,
      Math.max(MIN_ASSISTANT_WAKE_PERIOD_MS, profileWake.minPeriodMs ?? defaultWakeMinPeriodMs(maxPeriodMs)),
    );
    return { minPeriodMs, maxPeriodMs };
  }
  if (profileWake?.periodMs !== undefined) {
    return { minPeriodMs: profileWake.periodMs, maxPeriodMs: profileWake.periodMs };
  }
  const maxPeriodMs = DEFAULT_ASSISTANT_WAKE_PERIOD_MS;
  return { minPeriodMs: defaultWakeMinPeriodMs(maxPeriodMs), maxPeriodMs };
}

/** Reads a stored marker. Anything but a well-formed marker is no assistant, and invalid periods are dropped. */
export function parseStoredAssistant(value: unknown): PoSessionAssistant | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { wakePeriodMs, wakeMinPeriodMs, wakeMaxPeriodMs } = value as Record<string, unknown>;
  const hasLegacy = isAssistantWakePeriodMs(wakePeriodMs);
  const hasMin = isAssistantWakePeriodMs(wakeMinPeriodMs);
  const hasMax = isAssistantWakePeriodMs(wakeMaxPeriodMs);
  if (!hasMin && !hasMax) {
    return hasLegacy ? { wakePeriodMs } : {};
  }
  const min = hasMin ? wakeMinPeriodMs : undefined;
  const max = hasMax ? wakeMaxPeriodMs : undefined;
  if (min !== undefined && max !== undefined && min > max) {
    return hasLegacy ? { wakePeriodMs } : {};
  }
  return {
    ...(hasLegacy ? { wakePeriodMs } : {}),
    ...(min !== undefined ? { wakeMinPeriodMs: min } : {}),
    ...(max !== undefined ? { wakeMaxPeriodMs: max } : {}),
  };
}

/**
 * True only for a person-designated trusted assistant, whose durable marker lives in session metadata under the
 * legacy key. Approval admission reads it, so anything but a well-formed marker is an ordinary session.
 */
export function isTrustedAssistantMetadata(metadata: { readonly bot?: unknown }): boolean {
  // po-assistant-terminology: ignore - persisted po.session.metadata key
  return parseStoredAssistant(metadata.bot) !== undefined;
}

/** Execution-context reader of the durable trusted assistant marker. */
export function trustedAssistantReaders(read: () => Promise<{ readonly bot?: unknown }>) {
  const reader = async (): Promise<boolean> => isTrustedAssistantMetadata(await read());
  return { isTrustedAssistantSession: reader };
}

/** A session name as it reads after `@session:`: lowercase ASCII words joined by hyphens, empty for none. */
export function sessionMentionSlug(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

/** The shortest id prefix a `<slug>-<prefix>` mention accepts, so a typo rarely lands on another session. */
const MIN_MENTION_ID_PREFIX = 6;
const mentionIdChars = (id: string): string => id.toLowerCase().replace(/[^a-z0-9]/gu, '');

/**
 * The session a `@session:<token>` names among `candidates`: an exact id, else the one session with that slug,
 * else `<slug>-<id prefix>` (6 or more id characters) that fits exactly one session. Anything else names none.
 */
export function resolveSessionMention(
  token: string,
  candidates: readonly { readonly id: string; readonly name: string }[],
): string | undefined {
  if (candidates.some((candidate) => candidate.id === token)) return token;
  const slugs = candidates.map((candidate) => sessionMentionSlug(candidate.name));
  const bySlug = candidates.filter((_, index) => slugs[index] !== '' && slugs[index] === token);
  if (bySlug.length > 0) return bySlug.length === 1 ? bySlug[0]!.id : undefined;
  const byPrefix = candidates.filter((candidate, index) => {
    const slug = slugs[index]!;
    if (slug === '' || !token.startsWith(`${slug}-`)) return false;
    const prefix = token.slice(slug.length + 1);
    return (
      prefix.length >= MIN_MENTION_ID_PREFIX &&
      /^[a-z0-9]+$/u.test(prefix) &&
      mentionIdChars(candidate.id).startsWith(prefix)
    );
  });
  return byPrefix.length === 1 ? byPrefix[0]!.id : undefined;
}

/** What `session` goes by after `@session:`: its slug when unique, else `<slug>-<id prefix>`, else its id. */
export function sessionMentionToken(
  session: { readonly id: string; readonly name: string },
  candidates: readonly { readonly id: string; readonly name: string }[],
): string {
  const slug = sessionMentionSlug(session.name);
  if (slug === '') return session.id;
  if (resolveSessionMention(slug, candidates) === session.id) return slug;
  const chars = mentionIdChars(session.id);
  for (let length = MIN_MENTION_ID_PREFIX; length <= chars.length; length += 1) {
    const token = `${slug}-${chars.slice(0, length)}`;
    if (resolveSessionMention(token, candidates) === session.id) return token;
  }
  return session.id;
}
