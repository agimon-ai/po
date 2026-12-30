import type { PoApprovalPrompt } from '@agimon-ai/po-core/web';

import type {
  ApprovalActivityPayload,
  ApprovalCardWire,
  ApprovalFailureCode,
  ApprovalPinnedArtifactRef,
} from '../../../../../types/approvalActivity';

/** The host contract's prompt parser (`parsePoApprovalPrompt`), passed in so this stays host-neutral. */
export type ParsePrompt = (input: unknown) => PoApprovalPrompt | undefined;

const REASON_LIMIT = 600;
const NAME_LIMIT = 200;
/** One report plus up to eight evidence artifacts. */
const PIN_LIMIT = 9;

function parsePinnedArtifacts(raw: unknown): ApprovalPinnedArtifactRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const refs: ApprovalPinnedArtifactRef[] = [];
  for (const item of raw) {
    if (refs.length >= PIN_LIMIT) break;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.approvalId !== 'string' ||
      typeof entry.revision !== 'number' ||
      !Number.isSafeInteger(entry.revision) ||
      typeof entry.pinIndex !== 'number' ||
      !Number.isSafeInteger(entry.pinIndex) ||
      entry.pinIndex < 0 ||
      typeof entry.sha256 !== 'string' ||
      typeof entry.sizeBytes !== 'number' ||
      typeof entry.label !== 'string' ||
      typeof entry.path !== 'string'
    ) {
      continue;
    }
    refs.push({
      approvalId: entry.approvalId.slice(0, NAME_LIMIT),
      revision: entry.revision,
      pinIndex: entry.pinIndex,
      sha256: entry.sha256,
      sizeBytes: entry.sizeBytes,
      label: entry.label.slice(0, NAME_LIMIT),
      path: entry.path.slice(0, 512),
      ...(entry.role === 'report' || entry.role === 'evidence' ? { role: entry.role } : {}),
      ...(entry.origin === 'request' || entry.origin === 'assistant' ? { origin: entry.origin } : {}),
      ...(typeof entry.folderPath === 'string' && entry.folderPath !== ''
        ? { folderPath: entry.folderPath.slice(0, 512) }
        : {}),
    });
  }
  return refs.length > 0 ? refs : undefined;
}

function parseCard(input: unknown, parsePrompt: ParsePrompt): ApprovalCardWire | null {
  const prompt = parsePrompt(input);
  if (prompt === undefined) return null;
  const {
    revision,
    state,
    reason,
    sessionGone,
    sessionName,
    workspaceName,
    workspaceId,
    sessionId,
    pinnedEvidenceCount,
    pinnedArtifacts,
    hostLabel,
    eligibleAuthority,
    canInspectEvidence,
    ownerOnly,
    verifyDevice,
  } = input as Record<string, unknown>;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (state !== 'pending' && state !== 'approved' && state !== 'running' && state !== 'interrupted') return null;
  if (eligibleAuthority !== undefined && eligibleAuthority !== 'owner' && eligibleAuthority !== 'interacting-member')
    return null;
  if (canInspectEvidence !== undefined && typeof canInspectEvidence !== 'boolean') return null;
  const authority = ownerOnly === true ? 'owner' : eligibleAuthority;
  const restricted = canInspectEvidence === false || (authority !== undefined && prompt.canDecide !== true);
  const parsedPins = parsePinnedArtifacts(pinnedArtifacts);
  return {
    ...(restricted
      ? {
          id: prompt.id,
          title: prompt.title,
          summary: '',
          operation: prompt.operation,
          requirement: prompt.requirement,
          toolCallId: prompt.toolCallId,
          canDecide: false,
        }
      : prompt),
    ...(ownerOnly === true ? { ownerOnly: true as const } : {}),
    ...(verifyDevice === true ? { verifyDevice: true as const } : {}),
    ...(authority === undefined ? {} : { eligibleAuthority: authority }),
    ...(restricted ? { canInspectEvidence: false } : canInspectEvidence === true ? { canInspectEvidence: true } : {}),
    revision,
    state,
    ...((state === 'pending' || state === 'approved') && sessionGone === true ? { sessionGone: true as const } : {}),
    ...(!restricted && typeof reason === 'string' ? { reason: reason.slice(0, REASON_LIMIT) } : {}),
    ...(typeof sessionName === 'string' && sessionName !== '' ? { sessionName: sessionName.slice(0, NAME_LIMIT) } : {}),
    ...(typeof workspaceName === 'string' && workspaceName !== ''
      ? { workspaceName: workspaceName.slice(0, NAME_LIMIT) }
      : {}),
    ...(typeof workspaceId === 'string' && workspaceId !== '' ? { workspaceId: workspaceId.slice(0, NAME_LIMIT) } : {}),
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId: sessionId.slice(0, NAME_LIMIT) } : {}),
    ...(!restricted &&
    typeof pinnedEvidenceCount === 'number' &&
    Number.isSafeInteger(pinnedEvidenceCount) &&
    pinnedEvidenceCount > 0
      ? { pinnedEvidenceCount }
      : {}),
    ...(restricted || parsedPins === undefined ? {} : { pinnedArtifacts: parsedPins }),
    ...(typeof hostLabel === 'string' && hostLabel !== '' ? { hostLabel: hostLabel.slice(0, NAME_LIMIT) } : {}),
  };
}

export function approvalAuthorityLabel(card: ApprovalCardWire, t: (key: string, fallback: string) => string) {
  if (card.eligibleAuthority === 'owner') return t('approval.ui.ownerAuthority', 'Needs org owner or admin');
  if (card.eligibleAuthority === 'interacting-member')
    return t('approval.ui.memberAuthority', 'Any interacting member');
  return undefined;
}

/** The channel payload; malformed items are dropped, a malformed payload is refused. */
export function parseApprovalActivity(input: unknown, parsePrompt: ParsePrompt): ApprovalActivityPayload | null {
  const payload = input as { approvals?: unknown; voiceCard?: ApprovalActivityPayload['voiceCard'] } | null;
  const approvals = payload?.approvals;
  if (!Array.isArray(approvals)) return null;
  const { hostId, sessionId, approvalId, revision } = payload?.voiceCard ?? {};
  return {
    ...(typeof hostId === 'string' &&
    hostId.trim() &&
    typeof sessionId === 'string' &&
    sessionId.trim() &&
    typeof approvalId === 'string' &&
    approvalId.trim() &&
    typeof revision === 'number' &&
    Number.isSafeInteger(revision) &&
    revision > 0
      ? { voiceCard: { hostId, sessionId, approvalId, revision } }
      : {}),
    approvals: approvals
      .map((item) => parseCard(item, parsePrompt))
      .filter((card): card is ApprovalCardWire => card !== null),
  };
}

export function staleDecisionProblem(t: (key: string, fallback: string) => string): string {
  return t('approval.ui.refreshBeforeDeciding', 'This request changed. Po needs to refresh it before you can decide.');
}

/** A method reply; never present transport or server exception details. */
export function decisionFailure(
  reply: unknown,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): string | undefined {
  const value = reply as { ok?: unknown; message?: unknown; code?: unknown } | null;
  if (value?.ok === true) return undefined;
  const notConnected = t('approval.ui.notConnected', 'Approvals are not connected yet.');
  const hostDisconnected = t(
    'approval.ui.hostDisconnected',
    'The computer this request came from is not connected right now.',
  );
  const verifyDevice = t(
    'approval.error.verifyDevice',
    'This approval needs a device check. Update this app, or approve it on the computer.',
  );
  // Structured codes first; older hosts only send a message.
  if (value?.code === 'stale_revision') return staleDecisionProblem(t);
  if (value?.code === 'host_disconnected') return hostDisconnected;
  if (typeof value?.code === 'string')
    return t('approval.ui.recordFailure', 'Po could not record that answer. The card shows where things stand now.');
  const changed = 'This approval already changed. Its card shows where it is now.';
  const message = value?.message;
  if (
    typeof message === 'string' &&
    (message === changed ||
      message === t('approval.error.changed', 'This approval already changed. Its card shows where it is now.') ||
      /revision[ _-]+mismatch|stale[ _-]+revision/iu.test(message))
  )
    return staleDecisionProblem(t);
  if (message === notConnected || message === hostDisconnected || message === verifyDevice) return message;
  return t('approval.ui.recordFailure', 'Po could not record that answer. The card shows where things stand now.');
}

/** A conflict stays on the refused revision until an authoritative update replaces it. */
export function settleDecisionProblems(
  previous: readonly ApprovalCardWire[],
  next: readonly ApprovalCardWire[],
  errors: Readonly<Record<string, string>> | undefined,
  staleProblem: string,
): Readonly<Record<string, string>> | undefined {
  if (errors === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(errors).filter(
      ([id, message]) =>
        message !== staleProblem ||
        previous.find((card) => card.id === id)?.revision === next.find((card) => card.id === id)?.revision,
    ),
  );
}

/** Same state labels in the cockpit and phone. */
export function isPlanApproval(card: ApprovalCardWire): boolean {
  return card.operation.kind === 'tool' && card.operation.name === 'complete_plan';
}

export function planProgress(
  card: ApprovalCardWire,
  compacting: boolean,
  t: (key: string, fallback: string) => string = (_, fallback) => fallback,
) {
  if (card.state !== 'running' || !isPlanApproval(card)) return undefined;
  return compacting
    ? t('approval.ui.planCompacting', 'Compacting session…')
    : t('approval.ui.planPreparing', 'Preparing to implement…');
}

export function approvalStateLabel(
  state: ApprovalCardWire['state'],
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): string {
  return {
    pending: t('approval.state.pending', 'Awaiting approval'),
    approved: t('approval.state.approved', 'Approved'),
    running: t('approval.state.running', 'Running…'),
    interrupted: t('approval.state.interrupted', 'Outcome uncertain'),
  }[state];
}

/**
 * Where a Home card came from: its session and workspace, for example "Weekly report · agiflow". The computer name
 * joins only when several computers share one queue, so a single-computer Home never repeats it.
 */
export function approvalOrigin(
  card: ApprovalCardWire,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
  { includeHost = false }: { readonly includeHost?: boolean } = {},
): string {
  return [
    card.sessionName ?? t('approval.ui.sessionFallback', 'A session'),
    card.workspaceName,
    includeHost ? card.hostLabel : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Sentence case for raw detail keys such as `file_path` or `targetPath`: "File path", "Target path". */
export function formatDetailLabel(label: string): string {
  const words = label
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
  if (words === '') return label;
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

const EVIDENCE_PREFIX = 'Agent evidence: ';

/** Splits details into the request's own and those the assistant added later (`Agent evidence: ...`). */
export function splitEvidenceDetails(details: NonNullable<ApprovalCardWire['details']>): {
  readonly request: NonNullable<ApprovalCardWire['details']>;
  readonly assistant: NonNullable<ApprovalCardWire['details']>;
} {
  const request: NonNullable<ApprovalCardWire['details']>[number][] = [];
  const assistant: NonNullable<ApprovalCardWire['details']>[number][] = [];
  for (const detail of details) {
    if (detail.label.startsWith(EVIDENCE_PREFIX))
      assistant.push({ ...detail, label: detail.label.slice(EVIDENCE_PREFIX.length) });
    else request.push(detail);
  }
  return { request, assistant };
}

/** Human file size: "512 B", "42 KB", "1.5 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}

/** The pinned snapshot of the card's HTML report, if one was pinned. */
export function pinnedReportRef(card: ApprovalCardWire): ApprovalPinnedArtifactRef | undefined {
  if (card.report === undefined) return undefined;
  const pins = card.pinnedArtifacts ?? [];
  return (
    pins.find((pin) => pin.role === 'report' && pin.path === card.report?.path) ??
    pins.find((pin) => pin.role === 'report')
  );
}

/** The snapshot index for one listed artifact, matched by path among evidence pins, never by list position. */
export function pinIndexForArtifact(card: ApprovalCardWire, path: string): number | undefined {
  return card.pinnedArtifacts?.find((pin) => pin.role !== 'report' && pin.path === path)?.pinIndex;
}

/** Scriptless, offline policy every pinned HTML report renders under. */
export const PINNED_REPORT_CSP =
  "default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; script-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:";

/** Total characters an assembled report may reach, below the phone's isolated content limit. */
export const PINNED_REPORT_MAX_CHARS = 3_500_000;

/** One sibling pinned file a report may use: CSS as text, images as base64. */
export interface PinnedReportAsset {
  readonly path: string;
  readonly mimeType: string;
  readonly encoding: 'utf8' | 'base64';
  readonly content: string;
}

function relativeTo(reportPath: string, assetPath: string): string {
  const folder = reportPath.includes('/') ? reportPath.slice(0, reportPath.lastIndexOf('/') + 1) : '';
  return folder !== '' && assetPath.startsWith(folder) ? assetPath.slice(folder.length) : assetPath;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Builds the document a pinned report renders as: the CSP comes first, sibling stylesheets are inlined as
 * `<style>` text, and sibling images become `data:` URLs while the whole stays within `maxChars`. Images that
 * would overflow are left out and listed in `omittedImages` so the view can say so.
 */
export function buildPinnedHtmlReportDocument(
  html: string,
  reportPath: string,
  siblingAssets: readonly PinnedReportAsset[],
  { maxChars = PINNED_REPORT_MAX_CHARS }: { readonly maxChars?: number } = {},
): { readonly html: string; readonly omittedImages: readonly string[] } {
  const head = `<head><meta http-equiv="Content-Security-Policy" content="${PINNED_REPORT_CSP}"></head>`;
  let body = html;
  const styles: string[] = [];
  for (const asset of siblingAssets) {
    if (asset.mimeType !== 'text/css' || asset.encoding !== 'utf8') continue;
    const relative = relativeTo(reportPath, asset.path);
    const link = new RegExp(
      `<link\\b[^>]*href=["'](?:\\./)?(?:${escapeRegExp(relative)}|${escapeRegExp(asset.path)})["'][^>]*>`,
      'giu',
    );
    if (!link.test(body)) continue;
    body = body.replace(link, '');
    styles.push(`<style>${asset.content.replace(/<\/style/giu, '<\\/style')}</style>`);
  }
  let assembled = head + styles.join('') + body;
  const omittedImages: string[] = [];
  for (const asset of siblingAssets) {
    if (!asset.mimeType.startsWith('image/') || asset.encoding !== 'base64') continue;
    const relative = relativeTo(reportPath, asset.path);
    const reference = new RegExp(
      `(["'(])(?:\\./)?(?:${escapeRegExp(relative)}|${escapeRegExp(asset.path)})(["')])`,
      'gu',
    );
    const matches = assembled.match(reference)?.length ?? 0;
    if (matches === 0) continue;
    const url = `data:${asset.mimeType};base64,${asset.content}`;
    const grown = assembled.length + matches * (url.length - relative.length);
    if (grown > maxChars) {
      omittedImages.push(asset.path);
      continue;
    }
    assembled = assembled.replace(reference, (_match, open: string, close: string) => `${open}${url}${close}`);
  }
  return { html: assembled, omittedImages };
}

/** An answer this page sent that the server has not reflected yet. */
export type ApprovalAnswer = 'approve' | 'deny' | 'dismiss';
export type ApprovalAnswers = Readonly<Record<string, ApprovalAnswer>>;

/**
 * The cards as the person sees them the moment they answer, before the server confirms:
 * denied and dismissed cards leave, approved ones read as approved.
 */
export function applyAnswers(
  cards: readonly ApprovalCardWire[],
  answers: ApprovalAnswers | undefined,
): readonly ApprovalCardWire[] {
  if (answers === undefined || Object.keys(answers).length === 0) return cards;
  return cards.flatMap((card) => {
    const answer = answers[card.id];
    if (answer === undefined) return [card];
    if (answer === 'approve') return [card.state === 'pending' ? { ...card, state: 'approved' as const } : card];
    return [];
  });
}

/** Keeps only the answers an authoritative list has not caught up with: the card is still there, still waiting. */
export function settleAnswers(cards: readonly ApprovalCardWire[], answers: ApprovalAnswers): ApprovalAnswers {
  const open = new Map(cards.map((card) => [card.id, card]));
  return Object.fromEntries(
    Object.entries(answers).filter(([id, answer]) => {
      const card = open.get(id);
      return card !== undefined && (answer === 'dismiss' || card.state === 'pending');
    }),
  );
}

export const waitingOnPerson = (card: ApprovalCardWire) =>
  card.state === 'pending' && card.sessionGone !== true && card.canDecide !== false;

/** Requests waiting on the person first, then the rest, each group in arrival order. */
export function pendingFirst<T>(items: readonly T[], cardOf: (item: T) => ApprovalCardWire): T[] {
  const waiting = (item: T) => waitingOnPerson(cardOf(item));
  return [...items.filter(waiting), ...items.filter((item) => !waiting(item))];
}

/** Count strictly cards that still need a human decision: pending, whose session is not gone, and decidable. */
export function actionableCount(cards: readonly ApprovalCardWire[]): number {
  let count = 0;
  for (const card of cards) {
    if (waitingOnPerson(card)) count += 1;
  }
  return count;
}

export interface HomeApproval {
  readonly sessionId: string;
  readonly card: ApprovalCardWire;
  readonly error?: string;
}

export interface HomeApprovalStatus {
  readonly offline: boolean;
  readonly snapshotError?: string;
}

type ActivityState = Readonly<
  Record<
    string,
    | {
        approvals: readonly ApprovalCardWire[];
        answers: ApprovalAnswers;
        error?: string;
        cardErrors?: Readonly<Record<string, string>>;
        snapshotError?: string;
      }
    | undefined
  >
>;

/** Every session's open cards for Home, oldest first within a session, each keeping its own card-scoped error. */
export function homeApprovals(state: ActivityState): HomeApproval[] {
  return Object.entries(state).flatMap(([sessionId, activity]) =>
    activity === undefined
      ? []
      : applyAnswers(activity.approvals, activity.answers).map((card) => {
          const cardError = activity.cardErrors?.[card.id] ?? activity.error;
          return {
            sessionId,
            card,
            ...(cardError === undefined ? {} : { error: cardError }),
          };
        }),
  );
}

/** Filter Home approvals by stable workspaceId, never by display name. */
export function filterHomeApprovalsByWorkspace(
  approvals: readonly HomeApproval[],
  workspaceId?: string,
): HomeApproval[] {
  if (!workspaceId) return [...approvals];
  return approvals.filter((approval) => approval.card.workspaceId === workspaceId);
}

const OFFLINE_ERROR_PATTERN = /\b(disconnect(?:ed)?|offline|not connected|closed|socket|network|econnrefused)\b/iu;

/** Distinguish a known disconnect / offline state from a transient refresh failure. */
export function isOfflineSnapshotError(error: string | undefined): boolean {
  return error !== undefined && OFFLINE_ERROR_PATTERN.test(error);
}

/** Propagates connection availability and snapshot error into Home even when zero cards are loaded. */
export function homeApprovalStatus(
  state: ActivityState,
  options: { readonly connected?: boolean; readonly hostSnapshotError?: string } = {},
): HomeApprovalStatus {
  const sessionSnapshotError = Object.values(state).find((entry) => entry?.snapshotError !== undefined)?.snapshotError;
  const snapshotError = options.hostSnapshotError ?? sessionSnapshotError;
  const offline = options.connected === false || isOfflineSnapshotError(snapshotError);
  return {
    offline,
    ...(snapshotError === undefined ? {} : { snapshotError }),
  };
}

export type ApprovalEvidencePreview =
  | {
      readonly ok: true;
      readonly label: string;
      readonly path: string;
      readonly sha256: string;
      readonly sizeBytes: number;
      readonly mimeType: string;
      readonly encoding: 'utf8' | 'base64';
      readonly content: string;
      readonly truncated: boolean;
    }
  | { readonly ok: false; readonly message: string; readonly code?: ApprovalFailureCode };

const FAILURE_CODES = new Set<string>([
  'stale_revision',
  'gone',
  'host_disconnected',
  'forbidden',
  'not_found',
  'too_large',
  'unavailable',
]);

export function parseEvidencePreview(reply: unknown): ApprovalEvidencePreview {
  const value = reply as Record<string, unknown> | null;
  if (
    value?.ok === true &&
    typeof value.label === 'string' &&
    typeof value.path === 'string' &&
    typeof value.sha256 === 'string' &&
    typeof value.sizeBytes === 'number' &&
    typeof value.mimeType === 'string' &&
    (value.encoding === 'utf8' || value.encoding === 'base64') &&
    typeof value.content === 'string' &&
    typeof value.truncated === 'boolean'
  ) {
    return {
      ok: true,
      label: value.label,
      path: value.path,
      sha256: value.sha256,
      sizeBytes: value.sizeBytes,
      mimeType: value.mimeType,
      encoding: value.encoding,
      content: value.content,
      truncated: value.truncated,
    };
  }
  const code =
    typeof value?.code === 'string' && FAILURE_CODES.has(value.code) ? (value.code as ApprovalFailureCode) : undefined;
  return {
    ok: false,
    message:
      typeof value?.message === 'string' && value.message !== ''
        ? value.message
        : 'Pinned evidence could not be loaded.',
    ...(code === undefined ? {} : { code }),
  };
}

const CALENDAR_OPERATIONS = new Set([
  'codemode:calendar.create',
  'codemode:calendar.update',
  'codemode:calendar.loopStart',
  'tool:calendar_schedule',
  'tool:loop_start',
]);

/** Calendar requests by exact operation identity, never by title text. */
export function isCalendarApproval(card: ApprovalCardWire): boolean {
  return CALENDAR_OPERATIONS.has(`${card.operation.kind}:${card.operation.name}`);
}

/** What one approval card and its review show, from the bounded description only; never the call's raw input. */
export interface ApprovalReview {
  /** The feature asking, as in `Calendar · Awaiting approval`. */
  readonly source: string | undefined;
  /** False only for a legacy Calendar request that lacks the details needed to approve it; it can still be rejected. */
  readonly reviewable: boolean;
  readonly details: NonNullable<ApprovalCardWire['details']>;
  readonly contentLabel: string;
  readonly rejectDescription: string;
  readonly approvedNote: string;
}

// Presentation only. Translated labels and server descriptions are not policy signals.
export function mcpActionReview(card: ApprovalCardWire, t: (key: string, fallback: string) => string) {
  if (
    card.source !== 'MCP' ||
    card.state !== 'pending' ||
    card.sessionGone ||
    (card.operation.kind !== 'tool' && card.operation.kind !== 'grant') ||
    isCalendarApproval(card) ||
    isPlanApproval(card)
  )
    return undefined;
  return {
    context: [card.workspaceName, card.sessionName].filter(Boolean).join(' / '),
    heading: t('approval.ui.reviewAction', 'Review action'),
    action: t('approval.ui.allowOnce', 'Allow once'),
  };
}

export function approvalReview(
  card: ApprovalCardWire,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): ApprovalReview {
  const details = card.details ?? [];
  if (card.operation.kind === 'escalation' || card.operation.kind === 'review')
    return {
      source: card.source ?? t('approval.ui.escalation', 'Escalation'),
      reviewable: true,
      details,
      contentLabel: t('approval.ui.proposalDetails', 'Proposal details'),
      rejectDescription: t('approval.ui.escalationDeniedNote', 'No tool will run. Your decision goes to the session.'),
      approvedNote: t(
        'approval.ui.escalationApprovedNote',
        'Approved. Your decision goes to the session (no tool runs automatically).',
      ),
    };
  if (card.operation.kind === 'grant')
    return {
      source: card.source,
      reviewable: true,
      details,
      contentLabel: t('approval.ui.textToApprove', 'Text to approve'),
      rejectDescription: t('approval.ui.requestWontRun', 'This request won’t run.'),
      approvedNote: t(
        'approval.ui.grantApprovedNote',
        'Approved once. Nothing ran yet; the agent can retry this exact action once.',
      ),
    };
  if (!isCalendarApproval(card))
    return {
      source: card.source,
      reviewable: true,
      details,
      contentLabel: t('approval.ui.textToApprove', 'Text to approve'),
      rejectDescription: t('approval.ui.requestWontRun', 'This request won’t run.'),
      approvedNote: isPlanApproval(card)
        ? t('approval.ui.planApproved', 'Plan approved.')
        : t('approval.ui.approvedNote', 'Approved. It runs when the session can.'),
    };
  const schedule = details.find(({ label }) => label === 'Schedule' || label === 'Change')?.value;
  const starts = details.find(({ label }) => label === 'Starts')?.value;
  const update = card.operation.name === 'calendar.update';
  const customLauncher = starts?.startsWith('Launcher:') === true;
  return {
    source: card.source ?? t('approval.ui.calendar', 'Calendar'),
    reviewable: Boolean(schedule),
    details: details.filter(({ label }) => label !== 'At a glance'),
    contentLabel: starts?.startsWith('Workflow:')
      ? t('approval.ui.workflowOverride', 'Workflow prompt override')
      : update
        ? t('approval.ui.prompt', 'Prompt')
        : t('approval.ui.promptToRun', 'Prompt Po will run'),
    rejectDescription: update
      ? t('approval.ui.changeWontRun', 'This change won’t be made.')
      : customLauncher
        ? t('approval.ui.launcherWontRun', 'This launcher won’t start.')
        : t('approval.ui.eventWontRun', 'This event won’t be scheduled.'),
    approvedNote: t('approval.ui.approvedSchedule', 'Approved. Waiting to schedule.'),
  };
}
