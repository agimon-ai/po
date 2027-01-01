import {
  PO_APPROVAL_ARTIFACT_FOLDER_PATTERN,
  PO_APPROVAL_REPORT_MAX_BYTES,
  PO_APPROVAL_TEXT_LIMITS,
  parseLiveGrantFields,
  type PoApprovalGrantEnvelope,
  PoApprovalPromptSchema,
  type PoApprovalDescription,
  type PoApprovalPinnedArtifact,
} from '@agimon-ai/po-core/approval';
import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { validateReviewBinding } from '@agimon-ai/po-core/review';
import { Cause, Context, Deferred, Effect, Exit, References, Result, Semaphore } from 'effect';
import { Check } from 'typebox/value';

import { ApprovalOperationError, ApprovalRequestError } from '../../dataTypes/approvalRootErrors';
import {
  APPROVAL_EVIDENCE_LABEL,
  ApprovalEscalateParametersSchema,
  ApprovalEvidenceParametersSchema,
} from '../../schemas/apiContracts';
import { reviewCardDigest, reviewConflictKey } from '../approvalStore';
import type { ApprovalRecord, ApprovalState, ApprovalStore } from '../approvalStore/type';
import {
  type ApprovalDecideContext,
  type ApprovalEscalateInput,
  type ApprovalOpenRecord,
  type ApprovalPinnedEvidenceResult,
  type ApprovalRoot,
  type ApprovalRootOptions,
  type ApprovalSessionBinding,
  type GrantDecisionStatus,
} from './type';

/** Outcomes the agent hears about once; withdrawn requests are its own doing and stay quiet. */
const REPORTED: readonly ApprovalState[] = ['succeeded', 'failed', 'denied', 'cancelled', 'interrupted'];
const OPEN: readonly ApprovalOpenRecord['state'][] = ['pending', 'approved', 'running', 'interrupted'];
const OWED: readonly ApprovalState[] = ['pending', 'approved', 'running', ...REPORTED];
/** Why a workflow that gave up takes back what its step session asked for. */
const ABANDONED_REASON = 'The workflow run ended before this could run.';
/** A result is reported to the agent as text; anything longer is cut. */
const RESULT_TEXT_LIMIT = 8_000;
const RECENT_APPROVAL_MS = 30_000;
const EVIDENCE_PREVIEW_MAX_BYTES = 64 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 2 * 1024 * 1024;
const GRANT_IDEMPOTENCY_PREFIX = 'po-grant:';
function liveSettlement(record: ApprovalRecord) {
  return (
    record.operation.kind === 'grant' &&
    (record.input as { settlementOwner?: unknown } | null)?.settlementOwner === 'live-router'
  );
}
function privateLive(record: ApprovalRecord) {
  return record.operation.name === 'computer_live_request' || record.operation.name === 'live_desktop.high_impact_act';
}
const STALE_MESSAGE = 'This approval already changed. Its card shows where it is now.';
const GONE_MESSAGE = 'This approval is no longer here.';
const ARTIFACT_FOLDER = new RegExp(PO_APPROVAL_ARTIFACT_FOLDER_PATTERN, 'u');
const REPORT_EXTENSION = /\.html?$/iu;

type PinTags = Pick<PoApprovalPinnedArtifact, 'role' | 'origin'>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Requests whose turn ended to wait for the person; their outcome must resume the session, whichever way it went. */
/** Most dormant sessions revived at once when the server starts with undelivered approved calls. */
export const STARTUP_WAKE_MAX_CONCURRENT = 4;

const ESCALATION_ROW_MAX = 300;
const ESCALATION_TRIED_MAX = 5;

const boundRow = (value: string): string =>
  value.length <= ESCALATION_ROW_MAX ? value : `${value.slice(0, ESCALATION_ROW_MAX - 3)}...`;

/**
 * Escalation card rows: 3 fixed rows, optional note, impact, and tried rows, then evidence details. Details that would
 * pass the card's row cap collapse into one final bounded "Additional evidence" row so the card never exceeds limits.
 */
export function escalationDetails(params: {
  readonly taskId?: number;
  readonly dispatchKey?: string;
  readonly dormantSeatWorkspaceId?: string;
  readonly expiresAt?: number;

  readonly target: string;
  readonly risk: string;
  readonly recommendation: string;
  readonly impact?: string;
  readonly tried?: readonly string[];
  readonly evidence?: {
    readonly note?: string;
    readonly details?: readonly { readonly label: string; readonly value: string }[];
  };
}): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [
    { label: 'Target', value: params.target },
    { label: 'Risk', value: params.risk },
    { label: 'Recommendation', value: params.recommendation },
  ];
  if (params.evidence?.note !== undefined) rows.push({ label: APPROVAL_EVIDENCE_LABEL, value: params.evidence.note });
  if (params.impact !== undefined) rows.push({ label: 'Impact', value: boundRow(params.impact) });
  if (params.taskId !== undefined) rows.push({ label: 'Task', value: String(params.taskId) });
  if (params.dispatchKey !== undefined) rows.push({ label: 'Dispatch', value: params.dispatchKey });
  if (params.dormantSeatWorkspaceId !== undefined)
    rows.push({ label: 'Dormant seat', value: params.dormantSeatWorkspaceId });
  if (params.expiresAt !== undefined) rows.push({ label: 'Expires', value: new Date(params.expiresAt).toISOString() });
  const tried = (params.tried ?? []).slice(0, ESCALATION_TRIED_MAX);
  if (tried.length > 0) rows.push({ label: 'What was tried', value: boundRow(tried.join('; ')) });
  const evidence = params.evidence?.details ?? [];
  const extra = evidence.map(({ label, value }) => ({ label: `${APPROVAL_EVIDENCE_LABEL}: ${label}`, value }));
  const room = PO_APPROVAL_TEXT_LIMITS.details - rows.length;
  if (extra.length <= room) return [...rows, ...extra];
  const kept = extra.slice(0, Math.max(0, room - 1));
  const rest = evidence.slice(kept.length).map(({ label, value }) => `${label}: ${value}`);
  return [...rows, ...kept, { label: 'Additional evidence', value: boundRow(rest.join('; ')) }];
}

export function waitsForDecision(record: ApprovalRecord): boolean {
  return (
    record.description.waitForDecision === true ||
    // Plan reviews saved before the flag existed still yield.
    (record.operation.kind === 'tool' && record.operation.name === 'complete_plan' && record.requirement === 'human')
  );
}

/** The last segment of a POSIX or Windows path; services take no `node:path`. */
function folderName(root: string | undefined): string | undefined {
  return root?.split(/[\\/]/).filter(Boolean).pop();
}

/** Text content of a tool result, else its JSON. */
function resultText(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  let text: string;
  if (Array.isArray(content) && content.every((part) => typeof part?.text === 'string'))
    text = content.map((part: { text: string }) => part.text).join('\n');
  else {
    try {
      text = JSON.stringify(result ?? null) ?? 'null';
    } catch {
      text = String(result);
    }
  }
  return text.length > RESULT_TEXT_LIMIT ? `${text.slice(0, RESULT_TEXT_LIMIT)}…` : text;
}

async function webSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function computeContentDigest(
  sha256Hex: (bytes: Uint8Array) => Promise<string>,
  operation: ApprovalRecord['operation'],
  description: ApprovalRecord['description'],
  pins: readonly PoApprovalPinnedArtifact[],
  grantEnvelope?: unknown,
): Promise<string> {
  const payload = JSON.stringify({
    operation,
    title: description.title,
    summary: description.summary,
    details: description.details ?? [],
    content: description.content ?? null,
    ...(description.report === undefined ? {} : { report: description.report }),
    // `role` joins only when set and `origin`/`artifactFolder` never do, so legacy digests stay unchanged.
    pins: pins.map((pin) => ({
      path: pin.path,
      label: pin.label,
      sha256: pin.sha256,
      sizeBytes: pin.sizeBytes,
      ...(pin.role === undefined ? {} : { role: pin.role }),
    })),
    ...(grantEnvelope === undefined ? {} : { grantEnvelope }),
  });
  return sha256Hex(new TextEncoder().encode(payload));
}

function guessMimeType(artifactPath: string, isText: boolean): string {
  const lower = artifactPath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.txt') || lower.endsWith('.log')) return 'text/plain';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'text/yaml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return isText ? 'text/plain' : 'application/octet-stream';
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function tooLarge(artifactPath: string): ApprovalRequestError {
  return new ApprovalRequestError({
    message: `HTML report '${artifactPath}' exceeds the ${PO_APPROVAL_REPORT_MAX_BYTES} byte limit.`,
    status: 400,
    code: 'too_large',
  });
}

function decodePreviewBytes(
  artifactPath: string,
  bytes: Uint8Array,
  options: { readonly full?: boolean; readonly role?: PoApprovalPinnedArtifact['role'] } = {},
): { mimeType: string; encoding: 'utf8' | 'base64'; content: string; truncated: boolean } {
  const binaryMime = guessMimeType(artifactPath, false);
  if (binaryMime === 'text/html' && (options.full === true || options.role === 'report')) {
    if (bytes.byteLength > PO_APPROVAL_REPORT_MAX_BYTES) throw tooLarge(artifactPath);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { mimeType: binaryMime, encoding: 'utf8', content: text, truncated: false };
    } catch {
      // Not UTF-8: fall back to the bounded preview below.
    }
  }
  if (binaryMime.startsWith('image/') && binaryMime !== 'image/svg+xml') {
    if (bytes.byteLength > MAX_IMAGE_PREVIEW_BYTES) {
      throw new ApprovalRequestError({
        message: `Pinned image '${artifactPath}' exceeds the ${MAX_IMAGE_PREVIEW_BYTES} byte preview limit.`,
        status: 400,
      });
    }
    return { mimeType: binaryMime, encoding: 'base64', content: bytesToBase64(bytes), truncated: false };
  }
  const truncated = bytes.byteLength > EVIDENCE_PREVIEW_MAX_BYTES;
  const slice = truncated ? bytes.subarray(0, EVIDENCE_PREVIEW_MAX_BYTES) : bytes;
  const hasNul = slice.includes(0);
  if (!hasNul) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(slice);
      return { mimeType: guessMimeType(artifactPath, true), encoding: 'utf8', content: text, truncated };
    } catch {
      // Fall through to base64 for binary files.
    }
  }
  return { mimeType: binaryMime, encoding: 'base64', content: bytesToBase64(slice), truncated };
}

function outcomeText(record: ApprovalRecord): string {
  if (record.operation.kind === 'grant') {
    const call = `${record.operation.name} (approval ${record.id})`;
    switch (record.state) {
      case 'succeeded':
        return `The person approved ${call} once. Nothing ran yet; retry this exact action once to spend the grant.`;
      case 'failed':
        return `The person approved ${call}, but minting the single-use grant failed: ${record.reason ?? 'unknown error'}. Nothing ran.`;
      case 'denied':
        return record.feedback === undefined
          ? `The person denied ${call}. Nothing ran. Do not retry the same call unchanged unless the person asks.`
          : `The person denied ${call}. Feedback: ${record.feedback}. Nothing ran.`;
      case 'cancelled':
        return `Approval ${call} was cancelled: ${record.reason ?? 'no longer active.'} Nothing ran.`;
      default:
        return `Approval ${call} ended in state ${record.state}. Nothing ran.`;
    }
  }
  if (record.operation.kind === 'escalation') {
    const label = `"${record.description.title}" (approval ${record.id})`;
    switch (record.state) {
      case 'succeeded':
        return record.feedback === undefined
          ? `The person approved escalation ${label}. No tool was executed automatically. This decision does not replace any required approval.`
          : `The person approved escalation ${label}. Note: ${record.feedback}. No tool was executed automatically. This decision does not replace any required approval.`;
      case 'denied':
        return record.feedback === undefined
          ? `The person denied escalation ${label}. Do not proceed with the proposed action.`
          : `The person denied escalation ${label}. Feedback: ${record.feedback}. Do not proceed with the proposed action.`;
      case 'cancelled':
        return `Escalation ${label} was cancelled: ${record.reason ?? 'no longer active.'}`;
      default:
        return `Escalation ${label} ended in state ${record.state}.`;
    }
  }
  const call = `${record.operation.name} (approval ${record.id})`;
  switch (record.state) {
    case 'succeeded':
      return `The person approved ${call} and it ran. Result:\n${typeof record.result === 'string' ? record.result : ''}`;
    case 'failed':
      return `The person approved ${call}, but it did not complete: ${record.reason ?? 'it failed.'}`;
    case 'denied':
      return record.feedback === undefined
        ? `The person denied ${call}. Nothing ran. Do not retry the same call unchanged unless the person asks.`
        : `The person denied ${call}. Nothing ran. This feedback does not approve anything; if you revise the call, submit the revised version for approval again.\nThe person's feedback:\n${record.feedback}\nEnd of the person's feedback.`;
    case 'cancelled':
      return `The person dismissed ${call} before it ran. Nothing ran.`;
    case 'interrupted':
      return `${call}: Outcome uncertain. ${record.reason ?? 'It may have partly run.'} Check before retrying.`;
    default:
      return `${call} ended in state ${record.state}.`;
  }
}

/**
 * The host's single approval authority. Runs approved calls and delivers outcomes per session, one at a time, so
 * attach, decide, and executor registration can never run the same call twice.
 */
export function createApprovalRoot(options: ApprovalRootOptions): ApprovalRoot {
  const sha256Hex = options.sha256Hex ?? webSha256Hex;
  // Receipts never enter storage. Re-read the broker under the decision lock.
  type Review = {
    channel: string;
    revision: number;
    liveReviewId: string;
    current: (record: ApprovalRecord) => Promise<boolean>;
  };
  const reviews = new Map<string, Map<string, Review>>();
  const rawStore = options.store;
  const closedError = () => new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
  const store: ApprovalStore = {
    lookupReviewReceipt: (...args) =>
      disposed ? Promise.reject(closedError()) : rawStore.lookupReviewReceipt(...args),
    revokeReviewReceipt: (...args) =>
      disposed ? Promise.reject(closedError()) : rawStore.revokeReviewReceipt(...args),
    settleReviewDecision: (...args) =>
      disposed ? Promise.reject(closedError()) : rawStore.settleReviewDecision(...args),
    insert: (...args) => (disposed ? Promise.reject(closedError()) : rawStore.insert(...args)),
    get: (...args) => (disposed ? Promise.reject(closedError()) : rawStore.get(...args)),
    findByIdempotencyKey: (...args) =>
      disposed ? Promise.reject(closedError()) : rawStore.findByIdempotencyKey(...args),
    ...(rawStore.findInFlightByIdempotencyKey
      ? {
          findInFlightByIdempotencyKey: (...args) =>
            disposed ? Promise.reject(closedError()) : rawStore.findInFlightByIdempotencyKey!(...args),
        }
      : {}),
    ...(rawStore.mintHookGrant
      ? {
          mintHookGrant: (...args) => (disposed ? Promise.reject(closedError()) : rawStore.mintHookGrant!(...args)),
        }
      : {}),
    ...(rawStore.checkHookGrants
      ? {
          checkHookGrants: (...args) => (disposed ? Promise.reject(closedError()) : rawStore.checkHookGrants!(...args)),
        }
      : {}),
    ...(rawStore.commitHookGrants
      ? {
          commitHookGrants: (...args) =>
            disposed ? Promise.reject(closedError()) : rawStore.commitHookGrants!(...args),
        }
      : {}),
    ...(rawStore.hookGrantStatus
      ? {
          hookGrantStatus: (...args) => (disposed ? Promise.reject(closedError()) : rawStore.hookGrantStatus!(...args)),
        }
      : {}),
    list: (...args) => (disposed ? Promise.reject(closedError()) : rawStore.list(...args)),
    update: async (...args) => {
      if (disposed) throw closedError();
      const updated = await rawStore.update(...args);
      if (updated) reviews.delete(updated.id);
      return updated;
    },
    ...(rawStore.setArtifactFolder
      ? {
          setArtifactFolder: (...args) =>
            disposed ? Promise.reject(closedError()) : rawStore.setArtifactFolder!(...args),
        }
      : {}),
    close: () => rawStore.close(),
  };
  function tryApproval<A>(work: () => PromiseLike<A>) {
    return Effect.tryPromise({ try: work, catch: (cause) => new ApprovalOperationError({ cause }) });
  }
  const run = async <T>(program: Effect.Effect<T, ApprovalOperationError | ApprovalRequestError>): Promise<T> => {
    const exit = await options.invocation.runExit(program);
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      throw error instanceof ApprovalOperationError ? error.cause : error;
    }
    return exit.value;
  };
  const locks = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  // Count queued callers too. Keep permits until admitted writes and executors settle.
  const locked = <T, E>(key: string, program: Effect.Effect<T, E>) =>
    Effect.suspend(() => {
      const lock = locks.get(key) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
      locks.set(key, lock);
      lock.users++;
      return lock.gate
        .withPermits(1)(Effect.uninterruptible(program))
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (--lock.users === 0) locks.delete(key);
            }),
          ),
        );
    });
  const runLocked = <T>(key: string, program: Effect.Effect<T, ApprovalOperationError | ApprovalRequestError>) =>
    run(locked(key, program));
  const nowFn = options.now ?? Date.now;
  const bindings = new Map<string, ApprovalSessionBinding>();
  const inFlight = new Set<Promise<void>>();
  const listeners = new Set<(sessionId: string) => void>();
  /** In-memory snapshot cache used when fs/snapshotDirectory is omitted in lightweight tests. */
  const memorySnapshots = new Map<string, Uint8Array>();
  let closing = false;
  let disposed = false;

  const track = <T>(work: () => Promise<T>): Promise<T> => {
    const promise = work();
    const settled = promise.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.finally(() => {
      inFlight.delete(settled);
    });
    return promise;
  };

  const note = (promise: Promise<unknown>): void => {
    const settled = promise.then(
      () => undefined,
      (error) => {
        if (disposed) return;
        try {
          options.onError(error);
        } catch (reportError) {
          // Surface a throwing error sink outside the tracked cleanup promise so quiesce still settles.
          queueMicrotask(() => {
            throw reportError instanceof Error ? reportError : new Error(String(reportError));
          });
        }
      },
    );
    inFlight.add(settled);
    void settled.finally(() => {
      inFlight.delete(settled);
    });
  };

  const emit = (event: string, fields: Readonly<Record<string, unknown>>): void => {
    try {
      options.onTelemetry?.(event, fields);
    } catch (error) {
      if (!disposed) options.onError(error);
    }
  };

  const canHibernatePending = (sessionId: string, owedRecords: readonly ApprovalRecord[]): boolean => {
    if (closing || disposed) return false;
    const { sessions } = options;
    if (sessions?.revive === undefined || sessions?.dormant === undefined) return false;
    return owedRecords.every(
      (record) =>
        record.state === 'pending' &&
        record.sessionId === sessionId &&
        record.quarantined !== true &&
        !liveSettlement(record) &&
        !privateLive(record),
    );
  };

  const changed = async (sessionId: string): Promise<void> => {
    if (disposed) return;
    if (options.setPendingCount !== undefined) {
      const owedRecords = await owed(sessionId);
      const pending = owedRecords.filter((record) => record.state === 'pending');
      options.setPendingCount(sessionId, pending.length, {
        durableDormancy: pending.length > 0 && canHibernatePending(sessionId, owedRecords),
      });
    }
    for (const listener of Array.from(listeners)) {
      try {
        listener(sessionId);
      } catch (error) {
        options.onError(error);
      }
    }
  };

  /** Runs `work` strictly after earlier work for the same session. */
  const serial = <T>(sessionId: string, program: Effect.Effect<T, ApprovalOperationError>): Promise<T> =>
    track(() => runLocked('session:' + sessionId, program));

  const runWithRegistryLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (options.delegationAuthority !== undefined) {
      return options.delegationAuthority.withRegistryLock(fn);
    }
    return fn();
  };

  const pinArtifacts = async (
    sessionId: string,
    artifacts: readonly { readonly path: string; readonly label: string }[] | undefined,
    failClosed: boolean,
    tags: PinTags = {},
  ): Promise<PoApprovalPinnedArtifact[]> => {
    if (!artifacts || artifacts.length === 0) return [];
    if (!options.readSessionArtifact) {
      if (failClosed) {
        throw new ApprovalRequestError({
          message: 'Artifact pinning is unavailable on this host. Nothing was submitted.',
          status: 400,
        });
      }
      return [];
    }
    const pins: PoApprovalPinnedArtifact[] = [];
    for (const artifact of artifacts) {
      const bytes = await options.readSessionArtifact(sessionId, artifact.path);
      if (bytes === undefined) {
        if (failClosed) {
          throw new ApprovalRequestError({
            message: `Referenced artifact '${artifact.path}' could not be read or pinned. Check the session-relative path.`,
            status: 400,
          });
        }
        continue;
      }
      if (tags.role === 'report' && bytes.byteLength > PO_APPROVAL_REPORT_MAX_BYTES) throw tooLarge(artifact.path);
      const sha256 = await sha256Hex(bytes);
      let snapshotPath = `snapshot:${sha256}`;
      if (options.fs && options.snapshotDirectory && options.fsContext) {
        const created = await options.fs.createDir(options.snapshotDirectory, { recursive: true }, options.fsContext);
        if (!created.ok) throw created.error;
        const joined = await options.fs.joinPath([options.snapshotDirectory, sha256], options.fsContext);
        if (!joined.ok) throw joined.error;
        snapshotPath = joined.value;
        const exists = await options.fs.exists(snapshotPath, options.fsContext);
        if (exists.ok && !exists.value) {
          const written = await options.fs.writeFile(snapshotPath, bytes, options.fsContext);
          if (!written.ok) throw written.error;
        }
      } else {
        memorySnapshots.set(sha256, new Uint8Array(bytes));
      }
      pins.push({
        path: artifact.path,
        label: artifact.label,
        sha256,
        snapshotPath,
        sizeBytes: bytes.byteLength,
        ...tags,
      });
    }
    return pins;
  };

  const readSnapshotBytes = async (pin: PoApprovalPinnedArtifact): Promise<Uint8Array | undefined> => {
    if (pin.snapshotPath.startsWith('snapshot:')) {
      const cached = memorySnapshots.get(pin.sha256);
      if (cached === undefined || cached.byteLength !== pin.sizeBytes) return undefined;
      if ((await sha256Hex(cached)) !== pin.sha256) return undefined;
      return cached;
    }
    if (!options.fs || !options.fsContext) return undefined;
    const reader = await options.fs.openBinaryReader(pin.snapshotPath, {}, options.fsContext);
    if (!reader.ok) return undefined;
    try {
      const info = await reader.value.info(options.fsContext);
      if (!info.ok || info.value.size !== pin.sizeBytes) return undefined;
      const data = await reader.value.read(0, info.value.size, options.fsContext);
      if (!data.ok) return undefined;
      if ((await sha256Hex(data.value)) !== pin.sha256) return undefined;
      return data.value;
    } finally {
      await reader.value.close(options.fsContext);
    }
  };

  const verifyPinnedSnapshots = async (pins: readonly PoApprovalPinnedArtifact[] | undefined): Promise<boolean> => {
    if (!pins || pins.length === 0) return true;
    if (!options.fs || !options.fsContext) return true;
    for (const pin of pins) {
      if (pin.snapshotPath.startsWith('snapshot:')) continue;
      if ((await readSnapshotBytes(pin)) === undefined) return false;
    }
    return true;
  };

  const owed = async (sessionId: string): Promise<ApprovalRecord[]> =>
    (await store.list({ sessionId, states: OWED })).filter((record) => record.deliveredAt === undefined);

  const onlyPending = (records: readonly ApprovalRecord[]): boolean =>
    records.length > 0 && records.every((record) => record.state === 'pending');

  /** Sessions whose last outcome delivery failed, retried once their agent settles. */
  const deliveryRetrySessions = new Set<string>();

  const sessionGone = (sessionId: string): boolean => {
    const { sessions } = options;
    if (sessions?.dormant === undefined || bindings.has(sessionId) || sessions.isLive(sessionId)) return false;
    return !sessions.dormant().some((entry) => entry.sessionId === sessionId);
  };

  /** A workflow step's owning session, when the step itself is dormant and cannot wake on its own. */
  const stepOwner = (sessionId: string): string | undefined => {
    const dormant = options.sessions?.dormant?.().find((entry) => entry.sessionId === sessionId);
    return dormant?.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE ? dormant.parentSessionId : undefined;
  };

  const wake = async (record: ApprovalRecord): Promise<void> => {
    const { sessions } = options;
    if (sessions === undefined || bindings.has(record.sessionId) || closing || disposed) return;
    const waiting = async (reason: string): Promise<void> => {
      if (record.state !== 'approved' || bindings.has(record.sessionId) || closing || disposed) return;
      if (await store.update(record.id, ['approved'], { reason })) {
        try {
          await changed(record.sessionId);
        } finally {
          if (bindings.has(record.sessionId) && !closing && !disposed) note(drain(record.sessionId));
        }
      }
    };
    if (sessions.isLive(record.sessionId)) return waiting('Waiting for the session to finish opening.');
    const target = stepOwner(record.sessionId) ?? record.sessionId;
    if (target !== record.sessionId && sessions.isLive(target)) return;
    if (!sessions.dormant?.().some((entry) => entry.sessionId === target) || !sessions.revive)
      return waiting('The session is gone, so this cannot run. Dismiss it to clear it.');
    const outcome = await sessions.revive(target, { automatic: true });
    if (outcome === 'paused') return waiting('The session is paused. It runs once the session opens again.');
    if (outcome === 'not_found') return waiting('The session is gone, so this cannot run. Dismiss it to clear it.');
  };

  /** Reconciles all pending optional escalation rows against current workspaces.json under workspaces.json.lock. */
  const reconcileEscalations = async (): Promise<void> => {
    const authority = options.delegationAuthority;
    if (authority === undefined || closing || disposed) return;
    const affectedSessions = new Set<string>();
    await authority.withRegistryLock(async () => {
      const pending = await store.list({ states: ['pending'] });
      for (const record of pending) {
        if (record.operation.kind !== 'escalation') continue;
        if (
          record.originWorkspaceId === undefined ||
          record.coordinatorWorkspaceId === undefined ||
          record.delegationAuthorityEpoch === undefined ||
          record.coordinationRevision === undefined
        ) {
          const cancelled = await store.update(
            record.id,
            ['pending'],
            {
              state: 'cancelled',
              reason: 'Escalation binding metadata is missing and cannot be verified.',
              finishedAt: nowFn(),
            },
            record.revision,
          );
          if (cancelled !== undefined) affectedSessions.add(record.sessionId);
          continue;
        }
        const check = authority.verifyEscalationBinding({
          originWorkspaceId: record.originWorkspaceId,
          originIncumbentSessionId: record.sessionId,
          coordinatorWorkspaceId: record.coordinatorWorkspaceId,
          delegationAuthorityEpoch: record.delegationAuthorityEpoch,
          coordinationRevision: record.coordinationRevision,
        });
        if (!check.ok) {
          const cancelled = await store.update(
            record.id,
            ['pending'],
            {
              state: 'cancelled',
              reason: check.message,
              finishedAt: nowFn(),
            },
            record.revision,
          );
          if (cancelled !== undefined) {
            affectedSessions.add(record.sessionId);
            emit('po_approval.escalation_revoked', {
              approvalId: record.id,
              reason: check.reason,
            });
          }
        }
      }
    });
    for (const sessionId of affectedSessions) {
      await changed(sessionId);
    }
  };

  let unsubscribeNomination: (() => void) | undefined;
  let cancelReadyWait: (() => void) | undefined;

  const readyPromise: Promise<void> = (async () => {
    const authority = options.delegationAuthority;
    if (authority !== undefined && authority.sessionsReady && !authority.sessionsReady()) {
      // Database binding can precede invocation admission. This wait belongs to the root, not a request.
      const ready = Deferred.makeUnsafe<void>();
      const finish = () => {
        Deferred.doneUnsafe(ready, Exit.void);
      };
      let stop: (() => void) | undefined;
      try {
        cancelReadyWait = finish;
        stop = authority.onSessionsReady?.(finish);
        if (!stop || authority.sessionsReady?.()) finish();
        await Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'))(Deferred.await(ready));
      } finally {
        cancelReadyWait = undefined;
        stop?.();
      }
    }
    if (closing || disposed) return;
    await reconcileEscalations();
    if (closing || disposed) return;
    unsubscribeNomination = authority?.onNominationChanged?.(() => {
      note(reconcileEscalations());
    });
    const pending = await store.list({ states: ['pending'] });
    for (const sessionId of new Set(pending.map((record) => record.sessionId))) {
      await changed(sessionId);
    }
    const decided = await store.list({ states: ['approved', 'denied', 'succeeded', 'failed', 'interrupted'] });
    const toWake: ApprovalRecord[] = [];
    const woken = new Set<string>();
    for (const record of decided) {
      if (
        record.deliveredAt !== undefined ||
        record.quarantined === true ||
        record.operation.kind === 'review' ||
        woken.has(record.sessionId) ||
        bindings.has(record.sessionId)
      )
        continue;
      const isEscalationOutcome =
        record.operation.kind === 'escalation' && (record.state === 'succeeded' || record.state === 'denied');
      const isWorkflowStepOutcome =
        (record.state === 'approved' || record.state === 'denied') && stepOwner(record.sessionId) !== undefined;
      // Per Decision #2, every undelivered approved or denied outcome wakes its dormant session once.
      const isDecidedCall = record.state === 'approved' || record.state === 'denied';
      if (!isEscalationOutcome && !isWorkflowStepOutcome && !isDecidedCall && !waitsForDecision(record)) continue;
      woken.add(record.sessionId);
      toWake.push(record);
    }
    // Not awaited: attaching sessions await readyPromise in drain. Bounded so a restart never revives everything at once.
    const wakeGate = Semaphore.makeUnsafe(STARTUP_WAKE_MAX_CONCURRENT);
    for (const record of toWake) {
      note(run(wakeGate.withPermits(1)(Effect.promise(() => wake(record)))));
    }
  })();
  note(readyPromise);

  const drainOnce = (sessionId: string) =>
    Effect.gen(function* () {
      yield* tryApproval(() => readyPromise);
      const binding = bindings.get(sessionId);
      if (binding === undefined || closing || disposed) return;
      for (const approved of yield* tryApproval(() => store.list({ sessionId, states: ['approved'] }))) {
        if (binding.signal.aborted || closing || disposed) return;
        // Decision-only escalations NEVER execute tools or mint grants.
        if (approved.operation.kind === 'escalation' || approved.operation.kind === 'review') continue;
        if (!binding.ready(approved.operation.kind)) continue;
        if (!(yield* tryApproval(() => verifyPinnedSnapshots(approved.artifactPins)))) {
          if (closing || disposed) return;
          yield* tryApproval(() =>
            store.update(approved.id, ['approved'], {
              state: 'failed',
              reason: 'Pinned artifact snapshot integrity check failed. Nothing ran.',
              finishedAt: nowFn(),
            }),
          );
          emit('po_approval.dispatch_aborted', { approvalId: approved.id, reason: 'digest_mismatch' });
          yield* tryApproval(() => changed(sessionId));
          continue;
        }
        if (binding.signal.aborted || closing || disposed || bindings.get(sessionId) !== binding) return;

        const canExecute = binding.canExecute?.bind(binding);
        if (canExecute && !(yield* tryApproval(() => canExecute(approved)))) continue;
        if (binding.signal.aborted || closing || disposed || bindings.get(sessionId) !== binding) return;
        const running = yield* tryApproval(() =>
          store.update(approved.id, ['approved'], { state: 'running', reason: undefined }, approved.revision),
        );
        if (running === undefined) continue;
        if (binding.signal.aborted || closing || disposed || bindings.get(sessionId) !== binding) {
          if (!disposed)
            yield* tryApproval(() => store.update(running.id, ['running'], { state: 'approved' }, running.revision));
          return;
        }
        yield* tryApproval(() => changed(sessionId));
        if (binding.signal.aborted || closing || disposed || bindings.get(sessionId) !== binding) {
          if (!disposed) {
            yield* tryApproval(() => store.update(running.id, ['running'], { state: 'approved' }, running.revision));
            yield* tryApproval(() => changed(sessionId));
          }
          return;
        }

        // Only this dispatch can signal a pre-execution hold, never a tool's arbitrary result.
        const held = Symbol();
        const result = yield* Effect.result(tryApproval(() => binding.run(running, binding.signal, held)));
        if (disposed) {
          if (!binding.signal.aborted && Result.isFailure(result)) options.onError(result.failure.cause);
          return;
        }
        if (Result.isSuccess(result) && result.success === held) {
          // Participation changed during verification. No executor ran, so the decision remains owed.
          yield* tryApproval(() => store.update(running.id, ['running'], { state: 'approved' }, running.revision));
          yield* tryApproval(() => changed(sessionId));
          continue;
        }
        if (binding.signal.aborted || Result.isFailure(result)) {
          const reason =
            Result.isFailure(result) && !binding.signal.aborted
              ? message(result.failure.cause)
              : 'The session closed while this was running. It may have partly run, and it was not retried.';
          yield* tryApproval(() =>
            store.update(running.id, ['running'], {
              state: binding.signal.aborted ? 'interrupted' : 'failed',
              reason,
              finishedAt: nowFn(),
            }),
          );
        } else {
          yield* tryApproval(() =>
            store.update(running.id, ['running'], {
              state: 'succeeded',
              result: resultText(result.success),
              finishedAt: nowFn(),
            }),
          );
        }
        yield* tryApproval(() => changed(sessionId));
      }

      if (disposed) return;
      for (const finished of yield* tryApproval(() => store.list({ sessionId, states: REPORTED }))) {
        if (
          finished.operation.kind === 'review' ||
          liveSettlement(finished) ||
          finished.deliveredAt !== undefined ||
          binding.signal.aborted ||
          closing ||
          disposed
        )
          continue;
        const delivered = yield* Effect.result(
          tryApproval(async () => binding.deliver(finished, outcomeText(finished))),
        );
        if (Result.isFailure(delivered)) {
          if (!disposed) options.onError(delivered.failure.cause);
          deliveryRetrySessions.add(sessionId);
          return;
        }
        if (disposed) return;
        if (delivered.success === 'held') continue;
        yield* tryApproval(() => store.update(finished.id, [finished.state], { deliveredAt: nowFn() }));
        yield* tryApproval(() => changed(sessionId));
      }
      deliveryRetrySessions.delete(sessionId);
    });

  const drain = (sessionId: string): Promise<void> => serial(sessionId, drainOnce(sessionId));

  return {
    displayText: (sessionId, msg) => bindings.get(sessionId)?.displayText?.(msg) ?? msg,
    active(sessionId) {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const records = await store.list({ sessionId });
        const cutoff = nowFn() - RECENT_APPROVAL_MS;
        return records.some(
          (record) =>
            record.state === 'pending' ||
            record.state === 'approved' ||
            record.state === 'running' ||
            Math.max(record.createdAt, record.decidedAt ?? 0, record.finishedAt ?? 0) > cutoff,
        );
      });
    },
    lookupReviewReceipt(sessionId, binding) {
      return track(async () => {
        await readyPromise;
        if (closing || disposed) throw closedError();
        return store.lookupReviewReceipt(sessionId, binding, nowFn());
      });
    },
    revokeReviewReceipt(sessionId, id, revision, context) {
      return track(async () => {
        await readyPromise;
        if (closing || disposed) throw closedError();
        if (
          !context.hostOwner ||
          context.scopedRelay ||
          context.signal?.aborted ||
          (context.channel !== 'web' && context.channel !== 'phone') ||
          (context.recheck && !(await context.recheck(sessionId)))
        )
          throw new ApprovalRequestError({ message: 'Only the host owner can revoke a review decision.', status: 403 });
        if (!(await store.revokeReviewReceipt(sessionId, id, revision, 'host:owner', nowFn())))
          throw new ApprovalRequestError({ message: STALE_MESSAGE, status: 409, code: 'stale_revision' });
        await changed(sessionId);
      });
    },
    requestReviewDecision(sessionId, input) {
      return track(async () => {
        const { binding, description, ttlMs = 86400000 } = structuredClone(input);
        if (
          !validateReviewBinding(binding) ||
          !Number.isSafeInteger(ttlMs) ||
          ttlMs <= 0 ||
          !Number.isSafeInteger(nowFn() + ttlMs)
        )
          throw new ApprovalRequestError({ message: 'Invalid review binding or lifetime.', status: 400 });
        const conflictKey = reviewConflictKey(binding);
        const operation = { kind: 'review' as const, name: 'review' };
        const { ownerOnly: _ownerOnly, evidenceRequired: _required, ...shown } = description;
        if (
          !Check(PoApprovalPromptSchema, {
            ...shown,
            id: conflictKey,
            toolCallId: conflictKey,
            operation,
            requirement: 'human',
          }) ||
          (description.evidenceRequired && !description.artifacts?.length) ||
          (description.report && !REPORT_EXTENSION.test(description.report.path))
        )
          throw new ApprovalRequestError({ message: 'Invalid review card.', status: 400 });
        await readyPromise;
        if (closing || disposed) throw closedError();
        const existing = async () => {
          const status = await store.lookupReviewReceipt(sessionId, binding, nowFn());
          if (status.state === 'unavailable') throw new ApprovalRequestError({ message: status.reason, status: 409 });
          return 'approvalId' in status ? { id: status.approvalId, deduplicated: true as const } : undefined;
        };
        const prior = await existing();
        if (prior) return prior;
        const artifactPins = [
          ...(await pinArtifacts(sessionId, description.artifacts, true, { origin: 'request' })),
          ...(await pinArtifacts(sessionId, description.report ? [description.report] : undefined, true, {
            role: 'report',
            origin: 'request',
          })),
        ];
        const review = { binding, ttlMs };
        const contentDigest = reviewCardDigest({ sessionId, operation, description, artifactPins, review });
        if (closing || disposed) throw closedError();
        const record = await store
          .insert(
            {
              sessionId,
              operation,
              description,
              toolCallId: conflictKey,
              conflictKey,
              requirement: 'human',
              input: null,
            },
            { review, artifactPins, contentDigest },
          )
          .catch(async (error) => {
            const other = await existing();
            if (other) return other;
            throw error;
          });
        if ('deduplicated' in record) return record;
        await changed(sessionId);
        return { id: record.id };
      });
    },
    submit(request) {
      return track(async () => {
        if (closing || disposed) throw new Error('Approvals are closed.');
        if (request.operation.kind === 'review')
          throw new ApprovalRequestError({ message: 'Use requestReviewDecision.', status: 400 });
        const evidenceRequired = request.description.evidenceRequired === true;
        if (evidenceRequired && (!request.description.artifacts || request.description.artifacts.length === 0)) {
          throw new ApprovalRequestError({
            message: 'Required evidence artifacts are missing. Nothing was submitted.',
            status: 400,
          });
        }
        const report = request.description.report;
        if (report !== undefined && !REPORT_EXTENSION.test(report.path)) {
          throw new ApprovalRequestError({
            message: 'The report must be an .html or .htm file. Nothing was submitted.',
            status: 400,
          });
        }
        const pins = [
          ...(await pinArtifacts(
            request.sessionId,
            request.description.artifacts,
            evidenceRequired || options.readSessionArtifact !== undefined,
            { origin: 'request' },
          )),
          ...(await pinArtifacts(
            request.sessionId,
            report === undefined ? undefined : [report],
            evidenceRequired || options.readSessionArtifact !== undefined,
            { role: 'report', origin: 'request' },
          )),
        ];
        if (evidenceRequired) {
          if (pins.length === 0) {
            throw new ApprovalRequestError({
              message: 'Required evidence could not be pinned. Nothing was submitted.',
              status: 400,
            });
          }
          for (const pin of pins) {
            const bytes = await readSnapshotBytes(pin);
            if (bytes === undefined) {
              throw new ApprovalRequestError({
                message: `Pinned evidence '${pin.path}' could not be verified.`,
                status: 400,
              });
            }
            decodePreviewBytes(pin.path, bytes, { role: pin.role });
          }
        }
        if (closing || disposed) throw new Error('Approvals are closed.');

        let storedRequest = request;
        let idempotencyKey: string | undefined;
        let grantEnvelope: PoApprovalGrantEnvelope | undefined;
        if (request.operation.kind === 'grant') {
          const raw = request.input as {
            formatVersion?: unknown;
            grant?: { owner?: unknown; operationName?: unknown; pin?: unknown };
            owner?: unknown;
            operationName?: unknown;
            pin?: unknown;
          } | null;
          const live = parseLiveGrantFields(raw, request.operation.name, nowFn());
          const inner = raw?.formatVersion === 2 && raw.grant ? raw.grant : raw;
          if (
            live === null ||
            (live &&
              (request.requirement !== 'human' ||
                request.description.ownerOnly !== true ||
                inner?.operationName !== request.operation.name ||
                typeof inner.owner !== 'string' ||
                typeof inner.pin !== 'string'))
          )
            throw new ApprovalRequestError({ message: 'Invalid or expired Live approval.', status: 400 });
          if (
            typeof inner?.owner === 'string' &&
            typeof inner.operationName === 'string' &&
            typeof inner.pin === 'string'
          ) {
            const envelope = {
              formatVersion: 2 as const,
              grant: {
                sessionId: request.sessionId,
                owner: inner.owner,
                operationName: inner.operationName,
                pin: inner.pin,
              },
            };
            grantEnvelope = live ? { ...envelope, ...live } : envelope;
            storedRequest = { ...request, input: grantEnvelope };
            idempotencyKey = `${GRANT_IDEMPOTENCY_PREFIX}${request.sessionId}:${inner.owner}:${inner.operationName}:${inner.pin}`;
            if (live) idempotencyKey = 'po-live-grant:' + JSON.stringify(grantEnvelope);
          }
        }

        const insertOnce = Effect.gen(function* () {
          if (idempotencyKey !== undefined && store.findInFlightByIdempotencyKey !== undefined) {
            const existing = yield* tryApproval(() =>
              store.findInFlightByIdempotencyKey!(request.sessionId, idempotencyKey!),
            );
            if (existing !== undefined) return { id: existing.id };
          }
          const contentDigest = yield* tryApproval(() =>
            computeContentDigest(sha256Hex, storedRequest.operation, storedRequest.description, pins, grantEnvelope),
          );
          // Let the store's pending conflict error reach the gate with its declared code intact.
          const record = yield* tryApproval(() =>
            store.insert(storedRequest, {
              contentDigest,
              ...(pins.length === 0 ? {} : { artifactPins: pins }),
              ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
            }),
          );
          emit('po_approval.submitted', {
            approvalId: record.id,
            kind: 'required',
            operationKind: record.operation.kind,
            operationClass: record.operation.name,
            requirement: record.requirement,
            hasContentDigest: true,
          });
          yield* tryApproval(() => changed(record.sessionId));
          return { id: record.id };
        });
        return idempotencyKey === undefined
          ? run(Effect.uninterruptible(insertOnce))
          : runLocked('grant:' + idempotencyKey, insertOnce);
      });
    },
    ...(rawStore.expireHookGrantsByApprovalIds
      ? {
          expireHookGrantsByApprovalIds(sessionId, ids) {
            return track(async () => {
              await readyPromise;
              if (closing || disposed) throw closedError();
              await rawStore.expireHookGrantsByApprovalIds!(sessionId, ids);
              await changed(sessionId);
            });
          },
        }
      : {}),
    markLiveSettlementDelivered(sessionId, id) {
      return track(async () => {
        if (closing || disposed) throw closedError();
        const record = await store.get(id);
        if (
          record?.sessionId !== sessionId ||
          !liveSettlement(record) ||
          !REPORTED.includes(record.state) ||
          record.deliveredAt !== undefined
        )
          return false;
        const updated = await store.update(id, [record.state], { deliveredAt: nowFn() }, record.revision);
        if (updated) await changed(sessionId);
        return updated !== undefined;
      });
    },
    listDecisions(sessionId, filter = {}) {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const records =
          filter.approvalId === undefined
            ? await store.list({ sessionId, correlationId: filter.correlationId })
            : [await store.get(filter.approvalId)];
        return records.flatMap((record) => {
          if (
            !record ||
            record.sessionId !== sessionId ||
            (filter.operationKind !== undefined && record.operation.kind !== filter.operationKind) ||
            (filter.operationName !== undefined && record.operation.name !== filter.operationName) ||
            (filter.conflictKey !== undefined && record.conflictKey !== filter.conflictKey) ||
            (filter.correlationId !== undefined && record.correlationId !== filter.correlationId)
          )
            return [];
          const {
            id,
            operation,
            correlationId,
            conflictKey,
            state,
            requirement,
            decidedAt,
            decidedBy,
            decidedChannel,
            deliveredAt,
            contentDigest,
          } = record;
          return [
            {
              ...(liveSettlement(record)
                ? {
                    liveFenceId: (record.input as { liveFenceId: string }).liveFenceId,
                    liveExpiresAt: (record.input as { liveExpiresAt: number }).liveExpiresAt,
                  }
                : {}),
              approvalId: id,
              operation,
              correlationId,
              conflictKey,
              state,
              requirement,
              decidedAt,
              decidedBy,
              decidedChannel,
              deliveredAt,
              contentDigest,
            },
          ];
        });
      });
    },
    grantDecisionStatus(sessionId, approvalId) {
      return track(async (): Promise<GrantDecisionStatus | undefined> => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const record = await store.get(approvalId);
        if (record?.sessionId !== sessionId || record.operation.kind !== 'grant') return undefined;
        switch (record.state) {
          case 'pending':
            return 'pending';
          case 'approved':
          case 'running':
            return 'approved';
          case 'denied':
            return 'denied';
          case 'cancelled':
          case 'withdrawn':
            return 'cancelled';
          case 'failed':
          case 'interrupted':
            if (liveSettlement(record) && (await store.hookGrantStatus?.(approvalId)) === 'spent') return 'uncertain';
            return 'failed';
          case 'succeeded': {
            const grantStatus = await store.hookGrantStatus?.(approvalId);
            if (grantStatus === 'minted') return 'minted';
            if (grantStatus === 'spent') return 'spent';
            if (grantStatus === 'expired') return 'expired';
            return 'lapsed';
          }
        }
      });
    },
    ...(rawStore.mintHookGrant
      ? {
          mintHookGrant(grant) {
            return track(async () => {
              if (closing || disposed) throw closedError();
              await readyPromise;
              if (closing || disposed) throw closedError();
              if ((await store.get(grant.approvalId))?.operation.kind === 'review') return;
              await store.mintHookGrant!(grant);
            });
          },
        }
      : {}),
    ...(rawStore.checkHookGrants
      ? {
          checkHookGrants(keys, grantOptions) {
            return track(async () => {
              if (closing || disposed) throw closedError();
              await readyPromise;
              if (closing || disposed) throw closedError();
              return store.checkHookGrants!(keys, grantOptions);
            });
          },
        }
      : {}),
    ...(rawStore.commitHookGrants
      ? {
          commitHookGrants(keys, grantOptions) {
            return track(async () => {
              if (closing || disposed) throw closedError();
              await readyPromise;
              if (closing || disposed) throw closedError();
              return store.commitHookGrants!(keys, grantOptions);
            });
          },
        }
      : {}),
    escalate(input: ApprovalEscalateInput) {
      return track(async () => {
        if (closing || disposed) throw new Error('Approvals are closed.');
        const { sessionId, caller, background, toolCallId, ...params } = input;
        if (!Check(ApprovalEscalateParametersSchema, params)) {
          emit('po_approval.escalation_refused', { reason: 'invalid_schema' });
          throw new ApprovalRequestError({
            message:
              'Escalation requires bounded proposal, target, risk, and recommendation fields with no unknown or executable fields.',
            status: 400,
          });
        }
        const authority = options.delegationAuthority;
        if (authority === undefined) {
          emit('po_approval.escalation_refused', { reason: 'authority_unavailable' });
          throw new ApprovalRequestError({
            message: 'Delegation authority is not available on this host.',
            status: 403,
          });
        }
        const details = escalationDetails(params);
        const artifacts = (params.evidence?.artifacts ?? []).map(({ path, label }) => ({
          path,
          label: `${APPROVAL_EVIDENCE_LABEL}: ${label}`,
        }));
        const description: PoApprovalDescription = {
          title: params.proposal,
          summary: params.recommendation,
          details,
          ...(artifacts.length === 0 ? {} : { artifacts }),
          ...(params.report === undefined ? {} : { report: { path: params.report.path, label: params.report.label } }),
          ownerOnly: true,
        };
        const { ownerOnly: _ownerOnly, ...shown } = description;
        const previewCard = {
          id: 'escalation-preview',
          toolCallId: toolCallId ?? 'escalation',
          operation: { kind: 'escalation' as const, name: 'approval.escalate' },
          requirement: 'human' as const,
          ...shown,
        };
        if (!Check(PoApprovalPromptSchema, previewCard)) {
          emit('po_approval.escalation_refused', { reason: 'schema_limits' });
          throw new ApprovalRequestError({
            message: `Escalation card exceeds limits (${PO_APPROVAL_TEXT_LIMITS.details} details, 8 session-relative artifacts).`,
            status: 400,
          });
        }

        if (caller === 'child' || background === true) {
          emit('po_approval.escalation_refused', { reason: 'not_main_foreground' });
          throw new ApprovalRequestError({
            message: 'Optional escalations must be submitted from a foreground main-agent run.',
            status: 403,
          });
        }

        if (
          params.idempotencyKey?.startsWith(GRANT_IDEMPOTENCY_PREFIX) ||
          params.idempotencyKey?.startsWith('po-live-grant:')
        ) {
          emit('po_approval.escalation_refused', { reason: 'reserved_idempotency_prefix' });
          throw new ApprovalRequestError({
            message: 'Idempotency key prefix po-grant: or po-live-grant: is reserved for host hook grants.',
            status: 400,
          });
        }
        const result = await authority.withRegistryLock(async () => {
          const verified = authority.verifyEscalationCaller(sessionId);
          if (!verified.ok) {
            emit('po_approval.escalation_refused', { reason: verified.reason });
            throw new ApprovalRequestError({
              message:
                verified.message + ' Report the blocker or request feedback instead. Keep unrelated work moving.',
              status: 403,
            });
          }
          if (params.idempotencyKey !== undefined) {
            const existing = await store.findByIdempotencyKey(sessionId, params.idempotencyKey);
            if (existing !== undefined) {
              if (existing.operation.kind !== 'escalation' || existing.state !== 'pending') {
                throw new ApprovalRequestError({
                  message: 'This key does not identify a pending escalation.',
                  status: 409,
                });
              }
              return { id: existing.id, deduplicated: true as const };
            }
          }
          const pins = [
            ...(await pinArtifacts(sessionId, artifacts, true, { origin: 'assistant' })),
            ...(await pinArtifacts(sessionId, params.report === undefined ? undefined : [params.report], true, {
              role: 'report',
              origin: 'assistant',
            })),
          ];
          const operation = { kind: 'escalation' as const, name: 'approval.escalate' };
          const { taskId, dispatchKey, dormantSeatWorkspaceId, expiresAt } = params;
          if (expiresAt !== undefined && expiresAt <= nowFn()) {
            throw new ApprovalRequestError({ message: 'Escalation deadline has passed.', status: 400 });
          }
          const contentDigest = await computeContentDigest(sha256Hex, operation, description, pins);
          const record = await store.insert(
            {
              sessionId,
              toolCallId: toolCallId ?? `escalation:${crypto.randomUUID()}`,
              operation,
              requirement: 'human',
              description,
              input: { taskId, dispatchKey, dormantSeatWorkspaceId, expiresAt },
            },
            {
              contentDigest,
              ...(pins.length === 0 ? {} : { artifactPins: pins }),
              ...(params.idempotencyKey === undefined ? {} : { idempotencyKey: params.idempotencyKey }),
              originWorkspaceId: verified.binding.originWorkspaceId,
              coordinatorWorkspaceId: verified.binding.coordinatorWorkspaceId,
              delegationAuthorityEpoch: verified.binding.delegationAuthorityEpoch,
              coordinationRevision: verified.binding.coordinationRevision,
            },
          );
          emit('po_approval.escalation_submitted', {
            approvalId: record.id,
            kind: 'escalation',
            pinnedEvidenceCount: pins.length,
            hasContentDigest: true,
          });
          return { id: record.id };
        });
        if (!result.deduplicated) await changed(sessionId);
        return result;
      });
    },
    readPinnedEvidence(
      sessionId: string,
      approvalId: string,
      revision: number,
      pinIndex: number,
      context?: ApprovalDecideContext,
      full?: boolean,
    ): Promise<ApprovalPinnedEvidenceResult> {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        await readyPromise;
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const record = await store.get(approvalId);
        if (record === undefined || record.sessionId !== sessionId) {
          throw new ApprovalRequestError({ message: 'Pinned evidence was not found.', status: 404 });
        }
        const isHostOwner = !context?.scopedRelay && (context?.hostOwner === true || context?.actor?.kind === 'host');
        if (record.description.ownerOnly === true && !isHostOwner) {
          throw new ApprovalRequestError({
            message: 'Only the owner of this host can inspect this evidence.',
            status: 403,
          });
        }
        if (!isHostOwner && context?.actor?.kind === 'member') {
          if (options.isActorCurrent !== undefined && !options.isActorCurrent(context.actor)) {
            throw new ApprovalRequestError({ message: 'You are no longer on this team.', status: 403 });
          }
          if (options.canInteract !== undefined && !options.canInteract(context.actor, record.sessionId)) {
            throw new ApprovalRequestError({
              message: 'You do not have permission to inspect this evidence.',
              status: 403,
            });
          }
        } else if (!isHostOwner && context?.actor === undefined && options.canInteract !== undefined) {
          throw new ApprovalRequestError({
            message: 'Authentication is required to inspect this evidence.',
            status: 403,
          });
        }
        if (record.revision !== revision) {
          throw new ApprovalRequestError({
            message: 'This approval changed. Refresh the card to inspect its current evidence.',
            status: 409,
            code: 'stale_revision',
          });
        }
        const pin = record.artifactPins?.[pinIndex];
        if (pin === undefined) {
          throw new ApprovalRequestError({ message: 'Pinned evidence item was not found.', status: 404 });
        }
        const bytes = await readSnapshotBytes(pin);
        if (bytes === undefined) {
          throw new ApprovalRequestError({
            message: 'Pinned evidence snapshot is missing or failed integrity verification.',
            status: 404,
          });
        }
        const decoded = decodePreviewBytes(pin.path, bytes, { role: pin.role, ...(full === true ? { full } : {}) });
        return {
          label: pin.label,
          path: pin.path,
          sha256: pin.sha256,
          sizeBytes: pin.sizeBytes,
          ...decoded,
        };
      });
    },
    reviewLive(sessionId, { approvalId, connectionId, channel, read }) {
      return track(() =>
        runLocked(
          'decision:' + approvalId,
          tryApproval(async () => {
            if (closing || disposed || !connectionId || (channel !== 'web' && channel !== 'phone')) return;
            const record = await store.get(approvalId);
            if (
              !record ||
              record.sessionId !== sessionId ||
              !privateLive(record) ||
              record.state !== 'pending' ||
              record.requirement !== 'human' ||
              !record.description.ownerOnly
            )
              return;
            const details = read(record.input);
            if (!details) return;
            const digest = await sha256Hex(new TextEncoder().encode(JSON.stringify(details)));
            const current = async (latest: ApprovalRecord) => {
              const value = read(latest.input);
              if (!value) return false;
              const json = JSON.stringify(value);
              return (
                (await sha256Hex(new TextEncoder().encode(json))) === digest &&
                JSON.stringify(read(latest.input)) === json
              );
            };
            if (closing || disposed || !(await current(record))) return;
            const liveReviewId = crypto.randomUUID();
            const viewers = reviews.get(approvalId) ?? new Map<string, Review>();
            viewers.set(connectionId, { channel, revision: record.revision, liveReviewId, current });
            reviews.set(approvalId, viewers);
            return { ...details, revision: record.revision, liveReviewId };
          }),
        ),
      );
    },
    getRecordForSession(sessionId, id) {
      return track(async () => {
        if (closing || disposed) throw closedError();
        const record = await store.get(id);
        return record?.sessionId === sessionId ? record : undefined;
      });
    },
    readPinBytes(sessionId, approvalId, pinIndex) {
      return track(async () => {
        if (closing || disposed) throw closedError();
        const record = await store.get(approvalId);
        const pin = record?.sessionId === sessionId ? record.artifactPins?.[pinIndex] : undefined;
        return pin === undefined ? undefined : readSnapshotBytes(pin);
      });
    },
    markArtifactFolder(sessionId, id, folder) {
      return track(async () => {
        if (closing || disposed) throw closedError();
        if (!ARTIFACT_FOLDER.test(folder))
          throw new ApprovalRequestError({ message: 'That is not an approval folder.', status: 400 });
        if (store.setArtifactFolder === undefined) return undefined;
        const record = await store.get(id);
        if (record?.sessionId !== sessionId)
          throw new ApprovalRequestError({ message: GONE_MESSAGE, status: 404, code: 'gone' });
        if (record.description.ownerOnly === true)
          throw new ApprovalRequestError({
            message: 'This approval stays with the host owner and has no folder.',
            status: 403,
          });
        if (record.description.artifactFolder === folder) return record;
        const next = await store.setArtifactFolder(id, folder);
        if (next !== undefined) await changed(sessionId);
        return next;
      });
    },
    attach(sessionId, binding) {
      if (closing || disposed) return () => {};
      bindings.set(sessionId, binding);
      note(changed(sessionId));
      const enqueue = options.enqueueAttach;
      if (enqueue === undefined) note(drain(sessionId));
      else {
        const done = Deferred.makeUnsafe<void, unknown>();
        enqueue(
          locked('session:' + sessionId, drainOnce(sessionId)).pipe(
            Effect.matchCause({
              onFailure: (cause) => Deferred.doneUnsafe(done, Exit.fail(Cause.squash(cause))),
              onSuccess: () => Deferred.doneUnsafe(done, Exit.void),
            }),
          ),
        );
        note(
          options.invocation.runExit(Deferred.await(done)).then((exit) => {
            if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
          }),
        );
      }
      return () => {
        if (bindings.get(sessionId) === binding) bindings.delete(sessionId);
      };
    },
    drain,
    decide(id, revision, decision, rawFeedback, context?: ApprovalDecideContext) {
      return track(() =>
        runLocked(
          'decision:' + id,
          Effect.gen(function* () {
            if (closing || disposed)
              return yield* Effect.fail(new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 }));
            yield* tryApproval(() => readyPromise);
            if (closing || disposed)
              return yield* Effect.fail(new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 }));
            const feedback = rawFeedback?.trim() || undefined;
            if (feedback !== undefined && feedback.length > PO_APPROVAL_TEXT_LIMITS.feedback)
              return yield* Effect.fail(
                new ApprovalRequestError({
                  message: `Feedback is too long. Keep it under ${PO_APPROVAL_TEXT_LIMITS.feedback} characters.`,
                }),
              );
            const record = yield* tryApproval(() => store.get(id));
            if (record === undefined)
              return yield* Effect.fail(new ApprovalRequestError({ message: GONE_MESSAGE, status: 404, code: 'gone' }));
            if (context?.channel === 'voice') {
              emit('po_approval.voice_stale_rejected', { approvalId: record.id, reason: 'app_only' });
              return yield* Effect.fail(
                new ApprovalRequestError({ message: 'Tool approvals must be decided in the app.', status: 403 }),
              );
            }
            const isReview = record.operation.kind === 'review';
            const isEscalation = record.operation.kind === 'escalation';
            if (feedback !== undefined && decision === 'approve' && !isEscalation && !isReview)
              return yield* Effect.fail(new ApprovalRequestError({ message: 'Feedback can only come with a denial.' }));
            const isHostOwner =
              !context?.scopedRelay && (context?.hostOwner === true || context?.actor?.kind === 'host');
            if (record.description.ownerOnly === true && !isHostOwner)
              return yield* Effect.fail(
                new ApprovalRequestError({
                  message: 'Only the owner of this host can decide this approval.',
                  status: 403,
                }),
              );
            if (record.description.verifyDevice === true && decision === 'approve' && context?.deviceVerified !== true)
              return yield* Effect.fail(
                new ApprovalRequestError({
                  message: 'This approval needs a device check. Update this app, or approve it on the computer.',
                  status: 403,
                }),
              );

            if (!isHostOwner && context?.actor?.kind === 'member') {
              if (options.isActorCurrent !== undefined && !options.isActorCurrent(context.actor)) {
                return yield* Effect.fail(
                  new ApprovalRequestError({ message: 'You are no longer on this team.', status: 403 }),
                );
              }
              if (options.canInteract !== undefined && !options.canInteract(context.actor, record.sessionId)) {
                return yield* Effect.fail(
                  new ApprovalRequestError({
                    message: 'You do not have permission to decide this approval.',
                    status: 403,
                  }),
                );
              }
            }

            const actor = context?.actor;
            const incarnation =
              actor?.kind === 'member' ? (actor.orgIncarnation ?? actor.membershipIncarnation) : undefined;
            const now = nowFn();
            const decidedBy =
              actor?.kind === 'member'
                ? incarnation === undefined
                  ? `member:${actor.issuer}\0${actor.subject}`
                  : JSON.stringify([actor.issuer, actor.subject, incarnation])
                : actor?.kind === 'host' || isHostOwner
                  ? 'host:owner'
                  : undefined;

            const commitDecision = async (): Promise<ApprovalRecord> => {
              if (context?.recheck && !(await context.recheck(record.sessionId)))
                throw new ApprovalRequestError({ message: 'Approval access changed.', status: 403 });
              if (isReview) {
                if (
                  !decidedBy ||
                  context?.signal?.aborted ||
                  (context?.channel !== 'web' && context?.channel !== 'phone')
                )
                  throw new ApprovalRequestError({ message: 'Authenticated human decision required.', status: 403 });
                for (const pin of record.artifactPins ?? [])
                  if (!(await readSnapshotBytes(pin)))
                    throw new ApprovalRequestError({ message: 'Review evidence unavailable.', status: 409 });
                const settled = await store.settleReviewDecision({
                  record,
                  revision,
                  decision,
                  decidedBy,
                  channel: context.channel,
                  feedback,
                  now,
                });
                if (!settled)
                  throw new ApprovalRequestError({ message: STALE_MESSAGE, status: 409, code: 'stale_revision' });
                return settled;
              }
              if (privateLive(record)) {
                const review = reviews.get(id)?.get(context?.connectionId ?? '');
                if (record.revision !== revision || record.state !== 'pending')
                  throw new ApprovalRequestError({ message: STALE_MESSAGE, status: 409, code: 'stale_revision' });
                if (
                  !isHostOwner ||
                  context?.hostOwner !== true ||
                  !context.connectionId ||
                  (context.channel !== 'web' && context.channel !== 'phone') ||
                  context.signal?.aborted ||
                  (decision === 'approve' &&
                    (!review ||
                      review.channel !== context.channel ||
                      review.revision !== revision ||
                      review.liveReviewId !== context.liveReviewId ||
                      !(await review.current(record)) ||
                      context.signal?.aborted))
                )
                  throw new ApprovalRequestError({
                    message: 'Review the current Live Desktop details in Desktop or on a paired phone.',
                    status: 403,
                    code: 'forbidden',
                  });
              }
              if (isEscalation && decision === 'approve') {
                const check =
                  options.delegationAuthority === undefined ||
                  record.originWorkspaceId === undefined ||
                  record.coordinatorWorkspaceId === undefined ||
                  record.delegationAuthorityEpoch === undefined ||
                  record.coordinationRevision === undefined
                    ? ({
                        ok: false,
                        reason: 'nomination_changed',
                        message: 'Escalation binding metadata is missing.',
                      } as const)
                    : options.delegationAuthority.verifyEscalationBinding({
                        originWorkspaceId: record.originWorkspaceId,
                        originIncumbentSessionId: record.sessionId,
                        coordinatorWorkspaceId: record.coordinatorWorkspaceId,
                        delegationAuthorityEpoch: record.delegationAuthorityEpoch,
                        coordinationRevision: record.coordinationRevision,
                      });
                if (!check.ok) {
                  await store.update(
                    id,
                    ['pending'],
                    { state: 'cancelled', reason: check.message, finishedAt: now },
                    revision,
                  );
                  emit('po_approval.escalation_revoked', { approvalId: record.id, reason: check.reason });
                  await changed(record.sessionId);
                  throw new ApprovalRequestError({ message: check.message, status: 409 });
                }
              }
              const patch =
                decision === 'approve'
                  ? isEscalation
                    ? {
                        state: 'succeeded' as const,
                        decidedAt: now,
                        finishedAt: now,
                        ...(decidedBy === undefined ? {} : { decidedBy }),
                        ...(feedback === undefined ? {} : { feedback }),
                      }
                    : { state: 'approved' as const, decidedAt: now, ...(decidedBy === undefined ? {} : { decidedBy }) }
                  : {
                      state: 'denied' as const,
                      decidedAt: now,
                      finishedAt: now,
                      ...(decidedBy === undefined ? {} : { decidedBy }),
                      ...(feedback === undefined ? {} : { feedback }),
                    };
              const updated = await store.update(
                id,
                ['pending'],
                { ...patch, decidedChannel: context?.channel },
                revision,
              );
              if (updated === undefined) {
                throw new ApprovalRequestError({ message: STALE_MESSAGE, status: 409, code: 'stale_revision' });
              }
              return updated;
            };

            const next = yield* tryApproval(() =>
              isEscalation ? runWithRegistryLock(commitDecision) : commitDecision(),
            );

            emit('po_approval.decided', {
              approvalId: next.id,
              kind: isEscalation ? 'escalation' : 'required',
              operationClass: next.operation.name,
              decision,
              channel: context?.channel,
              actorKind: isHostOwner ? 'owner' : 'member',
              waitMs: Math.max(0, now - next.createdAt),
            });
            yield* tryApproval(() => changed(next.sessionId));
            if (isReview) return next;
            if (bindings.has(next.sessionId)) note(drain(next.sessionId));
            else if (
              isEscalation ||
              decision === 'approve' ||
              decision === 'deny' ||
              waitsForDecision(next) ||
              stepOwner(next.sessionId) !== undefined
            )
              note(wake(next));
            return next;
          }),
        ),
      );
    },
    unsettled(sessionId) {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        return owed(sessionId);
      });
    },
    blocksAutomaticResume(sessionId) {
      return track(async () => {
        if (closing || disposed) return false;
        return (await owed(sessionId)).some((record) => waitsForDecision(record) && record.quarantined !== true);
      });
    },
    retryDeliveryIfNeeded(sessionId) {
      if (!deliveryRetrySessions.has(sessionId) || closing || disposed) return Promise.resolve();
      return drain(sessionId);
    },
    detachIfPending: (sessionId) =>
      serial(
        sessionId,
        Effect.gen(function* () {
          if (closing || disposed) return false;
          const binding = bindings.get(sessionId);
          if (binding === undefined || !onlyPending(yield* tryApproval(() => owed(sessionId)))) return false;
          if (closing || disposed || bindings.get(sessionId) !== binding) return false;
          bindings.delete(sessionId);
          if (onlyPending(yield* tryApproval(() => owed(sessionId)))) return true;
          if (closing || disposed) return false;
          bindings.set(sessionId, binding);
          note(drain(sessionId));
          return false;
        }),
      ),
    abandon(sessionId) {
      return track(async () => {
        if (closing || disposed) throw new Error('Approvals are closed.');
        const now = nowFn();
        let count = 0;
        for (const record of await store.list({ sessionId, states: ['pending', 'approved'] })) {
          const next = await store.update(record.id, [record.state], {
            state: record.state === 'pending' ? 'withdrawn' : 'cancelled',
            reason: ABANDONED_REASON,
            finishedAt: now,
            deliveredAt: now,
          });
          if (next !== undefined) count += 1;
        }
        if (count > 0) await changed(sessionId);
        return count;
      });
    },
    abandonIds(ids) {
      return track(async () => {
        if (closing || disposed) throw new Error('Approvals are closed.');
        const wanted = new Set(ids.filter((id) => id !== ''));
        if (wanted.size === 0) return 0;
        const now = nowFn();
        let count = 0;
        const touched = new Set<string>();
        for (const id of wanted) {
          const record = await store.get(id);
          if (record === undefined || (record.state !== 'pending' && record.state !== 'approved')) continue;
          const next = await store.update(record.id, [record.state], {
            state: record.state === 'pending' ? 'withdrawn' : 'cancelled',
            reason: ABANDONED_REASON,
            finishedAt: now,
            deliveredAt: now,
          });
          if (next !== undefined) {
            count += 1;
            touched.add(record.sessionId);
          }
        }
        for (const sessionId of touched) await changed(sessionId);
        return count;
      });
    },
    withdraw(sessionId, id) {
      return track(async () => {
        if (closing || disposed) throw new Error('Approvals are closed.');
        const record = await store.get(id);
        if (record?.sessionId !== sessionId) return undefined;
        const now = nowFn();
        const next = await store.update(id, ['pending'], { state: 'withdrawn', finishedAt: now, deliveredAt: now });
        if (next !== undefined) await changed(sessionId);
        return next;
      });
    },
    attachEvidence(sessionId, input) {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        if (!Check(ApprovalEvidenceParametersSchema, input))
          throw new ApprovalRequestError({
            message: 'Evidence needs an approval id and a note, details or session artifacts within their limits.',
            status: 400,
          });
        const { id, note: evidenceNote, details = [], artifacts = [], report } = input;
        if (evidenceNote === undefined && details.length === 0 && artifacts.length === 0 && report === undefined)
          throw new ApprovalRequestError({
            message: 'Add a note, details, artifacts or a report as evidence.',
            status: 400,
          });
        const record = await store.get(id);
        if (record?.sessionId !== sessionId)
          throw new ApprovalRequestError({ message: GONE_MESSAGE, status: 404, code: 'gone' });
        if (record.state !== 'pending' || record.operation.kind === 'review')
          throw new ApprovalRequestError({
            message: 'Evidence can only be added while the approval is waiting for the person.',
          });
        const prefix = `${APPROVAL_EVIDENCE_LABEL}: `;
        const description = {
          ...record.description,
          details: [
            ...(record.description.details ?? []),
            ...(evidenceNote === undefined ? [] : [{ label: APPROVAL_EVIDENCE_LABEL, value: evidenceNote }]),
            ...details.map(({ label, value }) => ({ label: `${prefix}${label}`, value })),
          ],
          artifacts: [
            ...(record.description.artifacts ?? []),
            ...artifacts.map(({ path, label }) => ({ path, label: `${prefix}${label}` })),
          ],
          // A report is the assistant's own summary page, so its label keeps no evidence prefix.
          ...(report === undefined ? {} : { report: { path: report.path, label: report.label } }),
        };
        const { ownerOnly: _ownerOnly, ...shown } = description;
        const card = {
          id,
          toolCallId: record.toolCallId,
          operation: record.operation,
          requirement: record.requirement,
        };
        if (!Check(PoApprovalPromptSchema, { ...card, ...shown }))
          throw new ApprovalRequestError({
            message: `The card holds at most ${PO_APPROVAL_TEXT_LIMITS.details} details and 8 session-relative artifacts. Nothing was added.`,
            status: 400,
          });
        const newlyAddedArtifacts = artifacts.map(({ path, label }) => ({ path, label: `${prefix}${label}` }));
        const failClosed = options.readSessionArtifact !== undefined;
        const newPins = await pinArtifacts(sessionId, newlyAddedArtifacts, failClosed, { origin: 'assistant' });
        const reportPins =
          report === undefined
            ? []
            : await pinArtifacts(sessionId, [report], failClosed, { role: 'report', origin: 'assistant' });
        const kept = (record.artifactPins ?? []).filter((pin) => reportPins.length === 0 || pin.role !== 'report');
        const pins = [...kept, ...newPins, ...reportPins];
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const contentDigest = await computeContentDigest(
          sha256Hex,
          record.operation,
          description,
          pins,
          record.operation.kind === 'grant' ? record.input : undefined,
        );
        const next = await store.update(
          id,
          ['pending'],
          {
            description,
            contentDigest,
            ...(pins.length === 0 ? {} : { artifactPins: pins }),
          },
          record.revision,
        );
        if (next === undefined)
          throw new ApprovalRequestError({ message: STALE_MESSAGE, status: 409, code: 'stale_revision' });
        await changed(sessionId);
        return next;
      });
    },
    dismiss(id, revision) {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const record = await store.get(id);
        if (record === undefined) throw new ApprovalRequestError({ message: GONE_MESSAGE, status: 404, code: 'gone' });
        if (!sessionGone(record.sessionId))
          throw new ApprovalRequestError({ message: 'Only a call whose session is gone can be dismissed.' });
        const next = await store.update(
          id,
          ['pending', 'approved'],
          { state: 'cancelled', finishedAt: nowFn() },
          revision ?? record.revision,
        );
        if (next === undefined)
          throw new ApprovalRequestError({ message: STALE_MESSAGE, status: 409, code: 'stale_revision' });
        await changed(next.sessionId);
        return next;
      });
    },
    open(sessionId) {
      return track(async () => {
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        await readyPromise;
        if (closing || disposed) throw new ApprovalRequestError({ message: 'Approvals are closed.', status: 409 });
        const records = (await store.list({ ...(sessionId === undefined ? {} : { sessionId }), states: OPEN })).filter(
          (record): record is ApprovalOpenRecord => record.state !== 'interrupted' || record.deliveredAt === undefined,
        );
        const live = new Map((options.sessions?.scopes?.() ?? []).map((scope) => [scope.sessionId, scope]));
        const dormant = new Map((options.sessions?.dormant?.() ?? []).map((entry) => [entry.sessionId, entry]));
        return records.map((record) => {
          const scope = live.get(record.sessionId);
          const dormantEntry = dormant.get(record.sessionId);
          const sessionName =
            scope?.assistantLabel ?? scope?.name ?? dormantEntry?.assistantLabel ?? dormantEntry?.name;
          const workspaceName = folderName(scope?.sessionContext?.workspaceRoot ?? scope?.cwd);
          const workspaceId = scope?.workspaceId ?? dormantEntry?.workspaceId;
          return {
            ...record,
            ...((record.state === 'pending' || record.state === 'approved') && sessionGone(record.sessionId)
              ? { sessionGone: true as const }
              : {}),
            ...(sessionName ? { sessionName } : {}),
            ...(workspaceName ? { workspaceName } : {}),
            ...(workspaceId ? { workspaceId } : {}),
          };
        });
      });
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async quiesce() {
      closing = true;
      cancelReadyWait?.();
      unsubscribeNomination?.();
      unsubscribeNomination = undefined;
      while (inFlight.size > 0) {
        await Promise.allSettled(inFlight);
      }
    },
    dispose() {
      closing = true;
      disposed = true;
      reviews.clear();
      cancelReadyWait?.();
      unsubscribeNomination?.();
      unsubscribeNomination = undefined;
      bindings.clear();
      listeners.clear();
      memorySnapshots.clear();
    },
  };
}
