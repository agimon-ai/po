import { AGENT_SETTLED_ENTRY_TYPE } from '@agimon-ai/po-core/headless';
// po-assistant-terminology: ignore - po-core exports, renamed by the core step
import {
  DEFAULT_ASSISTANT_WAKE_PERIOD_MS,
  type PoSessionAssistant,
  type ResolvedWakePeriodBounds,
  resolveWakePeriodBounds,
} from '@agimon-ai/po-core/hubChannel';
import type { PoTraceContext } from '@agimon-ai/po-core/telemetry';
import { Context, Effect, References } from 'effect';

import {
  EVALUATOR_DEFAULT_MAX_TURNS,
  EVALUATOR_DEFAULT_TIMEOUT_MS,
  LEGACY_PASSIVE_NOTICE_TYPE,
  LEGACY_WAKE_NUDGE_TYPE,
  SELF_WAKE_MAX_PROMPT,
  WAKE_NUDGE_TYPE,
  WAKE_OUTCOME_TYPE,
  WAKE_SETUP_TYPE,
} from '../../constants/wake';
import { buildWakeInitiativeDetails, normalizeNextWakeMs } from '../../schemas/wakeDecision';
import type { WakeProvider, WakeRecord, WakeSlot } from '../../schemas/wakeRecords';
import type { WakeDeadline, WakePlannerSettings } from '../wakeDeadlines/type';
import { deriveOpportunityIdentity } from '../wakeOpportunityPolicy';
import type { OpportunityFailureClass } from '../wakeOpportunityStore/type';
import { planWake } from '../wakePlanner';
import type { WakeDelivery } from '../wakeRoot/type';
import { sanitizeWakeUsage, WAKE_SPAN_NAME, wakeEvaluatorDisposition } from '../wakeTelemetry';
import type {
  WakeEvaluatorOutcome as WakeEvaluatorTelemetryOutcome,
  WakeEvaluatorOutcomeEntry,
  WakeEvaluatorTelemetryPayload,
  WakeSpanName,
} from '../wakeTelemetry/type';
import { wakePlacement } from './admission';
import type {
  Wake,
  WakeAdmission,
  WakeDescription,
  WakeEvaluationFailureReason,
  WakeEvaluationResult,
  WakeOpportunityMetadata,
  WakeOptions,
  WakeOutcome,
  WakeOutcomeEntry,
  WakeRecordsRead,
  WakeSetupEntry,
} from './type';

export const WAKE_ROUTINE_TYPE = 'po.wake-routine';
const isNudge = (type: string | undefined) => type === WAKE_NUDGE_TYPE || type === LEGACY_WAKE_NUDGE_TYPE;
/** A routine wake fires only after this long with no run. */
export const ROUTINE_QUIET_MS = 15 * 60 * 1000;
const DEFAULT_MAX_EVALUATION_RETRIES = 3;
const MAX_SUMMARY_LINES = 8;
const MAX_LINE = 120;
const MAX_ROUTINE_PROMPT = 500;
const MAX_ENTRY_SCAN = 400;
const BUILT_IN_REMINDER =
  'Review your standing work and choose the next useful action. Respect existing commitments and approval requirements.';
const GUIDANCE = [
  'Do not duplicate or retime commitments listed here.',
  'A wake does not authorize sending, publishing or other actions that need approval.',
  'Use your profile playbook to choose the most important unblocked work.',
  'Reconcile saved outcomes and approval receipts before retrying. Do not repeat an action with an uncertain outcome.',
];

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const lineOf = (entry: WakeRecord) => (entry.line ?? `- ${entry.title}`).slice(0, MAX_LINE);

/** Scheduling is driven by changes to the unshown set, never by its page count. */
export async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const windowKey = ({ id, start, end }: NonNullable<WakeRecord['objectiveWindow']>) => JSON.stringify([id, start, end]);

/** Match by an explicit objective and window, never by a title or approximate deadline. */
function selectLines(pending: ReadonlyMap<string, WakeRecord>) {
  const objectives = new Map<string, string>();
  const links = new Map<string, string>();
  for (const [key, entry] of pending) {
    if (entry.objectiveWindow) objectives.set(windowKey(entry.objectiveWindow), key);
    if (entry.linkedObjectiveWindow) links.set(windowKey(entry.linkedObjectiveWindow), key);
  }
  const included = new Map<string, WakeRecord>();
  const lines: string[] = [];
  for (const [key, entry] of pending) {
    if (lines.length === MAX_SUMMARY_LINES) break;
    if (included.has(key)) continue;
    const objective = entry.linkedObjectiveWindow && objectives.get(windowKey(entry.linkedObjectiveWindow));
    const task = entry.objectiveWindow && links.get(windowKey(entry.objectiveWindow));
    const pair = objective ?? task;
    const partner = pair && !included.has(pair) ? pending.get(pair) : undefined;
    const primary = objective && partner ? partner : entry;
    const linked = objective ? entry : partner;
    const prompt = primary.prompt?.trim();
    const text = prompt ? `- ${prompt.slice(0, MAX_ROUTINE_PROMPT)}` : lineOf(primary);
    included.set(key, entry);
    if (partner && pair && linked) {
      included.set(pair, partner);
      lines.push(`${text} · ${lineOf(linked)}`);
    } else lines.push(text);
  }
  const omitted = pending.size - included.size;
  if (omitted) lines.push(`(${omitted} more due. Use tasks.active() or objectives.status() when available.)`);
  return { included, lines };
}

async function routineBatch(due: readonly WakeRecord[], saved: Record<string, unknown> | undefined) {
  const previous = Array.isArray(saved?.['delivered']) ? saved['delivered'] : [];
  const known = new Set(previous);
  const awaitingAck = new Set(Array.isArray(saved?.['awaitingAck']) ? saved['awaitingAck'] : []);
  const delivered = new Set<string>();
  const pending = new Map<string, WakeRecord>();
  for (const entry of due) {
    const key = entry.deliveryKey
      ? JSON.stringify([entry.source, entry.deliveryKey])
      : await digest([entry.source, entry.title, entry.progress ?? '', entry.line, entry.prompt]);
    if (known.has(key)) {
      delivered.add(key);
      // A prior admission is durable; replay only the missing idempotent acknowledgement.
      if (awaitingAck.has(key) && entry.delivered && (!entry.isCurrent || (await entry.isCurrent())))
        await entry.delivered();
    } else pending.set(key, entry);
  }
  const key = await digest([...pending.keys()].sort());
  const fired = saved?.['key'] === key && saved['fired'] === true;
  return {
    delivered,
    pending,
    key,
    fired,
    changed: awaitingAck.size > 0 || delivered.size !== previous.length,
  };
}

export function idleReason(
  records: readonly WakeRecord[],
  at: number,
  repeated = false,
): import('../../schemas/wakeCheckpoint').IdleReason {
  if (records.some((r) => r.obstacle === 'approval')) return 'waiting-approval';
  if (repeated && records.some((r) => r.obstacle === 'untracked' || r.due)) return 'repeated-unchanged';
  if (records.some((r) => r.dueAt !== undefined && r.dueAt > at)) return 'not-yet-due';
  if (records.some((r) => r.obstacle || r.waitingObjectiveWindow || r.covers)) return 'suppressed';
  return 'healthy-idle';
}

/** One failed provider makes the whole read unavailable. */
export async function readWakeRecords(
  providers: readonly WakeProvider[],
  at: number,
  horizonMs: number,
): Promise<WakeRecordsRead> {
  try {
    const results = await Promise.all(
      providers.map(async (provider) => ({
        records: await provider.records(at, horizonMs),
        state: provider.readState ? await provider.readState(at, horizonMs) : undefined,
      })),
    );
    const raw = results.flatMap((entry) => entry.records);
    const tasks = new Set(raw.flatMap((r) => r.blocksTasks ?? []));
    const objectives = new Set(raw.flatMap((r) => r.blocksObjectives ?? []));
    const all = raw.map((r) => {
      const window = r.objectiveWindow ?? r.linkedObjectiveWindow;
      if (!(r.taskId !== undefined && tasks.has(r.taskId)) && !(window && objectives.has(window.id))) return r;
      return {
        ...r,
        due: false,
        prompt: undefined,
        line: '- Waiting on a blocker.',
        ...(window ? { waitingObjectiveWindow: window } : {}),
      };
    });
    // A linked work prompt must not bypass a task blocker or repeat a steer already seen in chat.
    // Keep the status lines and future transitions, including a running task's own wrap-up deadline.
    const waiting = new Set<string>();
    for (const entry of all) {
      if (entry.waitingObjectiveWindow) waiting.add(windowKey(entry.waitingObjectiveWindow));
      if (entry.objectiveWindow && !entry.due) waiting.add(windowKey(entry.objectiveWindow));
    }
    const records = waiting.size
      ? all.map((entry) => {
          const link = entry.objectiveWindow ?? entry.linkedObjectiveWindow;
          return entry.due && link && waiting.has(windowKey(link)) ? { ...entry, due: false } : entry;
        })
      : all;
    const guidance = providers
      .flatMap((provider, index) => (results[index]?.records.length ? (provider.guidance ?? []).slice(0, 8) : []))
      .slice(0, MAX_SUMMARY_LINES)
      .map((line) => line.slice(0, 240));
    const setups: WakeSetupEntry[] = [];
    for (let index = 0; index < providers.length; index++) {
      const setup = results[index]?.state?.setup;
      if (!setup) continue;
      const key = setup.key.trim();
      const lines = setup.lines
        .map((line) => line.trim().slice(0, 240))
        .filter((line) => line.length > 0)
        .slice(0, 2);
      if (key && lines.length) setups.push({ source: providers[index]!.source, key, lines });
    }
    // An empty answer is not a failed read. But another provider cannot vouch for a stall,
    // an overdue transition, or a domain that explicitly reports incomplete coverage.
    const sourceCoverage = {
      sources: results.length,
      empty: results.filter((entry) => !entry.records.length).length,
      covered: results.filter((entry) => entry.state?.fallbackCovered === true).length,
      gaps: results.filter(
        ({ records, state }) =>
          (state?.fallbackCovered === false && !state.setup) ||
          records.some((entry) => entry.obstacle === 'untracked' || (entry.dueAt !== undefined && entry.dueAt <= at)),
      ).length,
    };
    const providerFallbackCovered =
      sourceCoverage.covered > 0 && !sourceCoverage.gaps && !records.some((entry) => entry.due);
    return { status: 'ok', records, guidance, setups, sourceCoverage, providerFallbackCovered };
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : 'Wake records are unavailable.' };
  }
}

export interface WakePeriodSettings {
  readonly periodMs?: number;
  readonly minPeriodMs?: number;
  readonly maxPeriodMs?: number;
}

export type WakePeriodBounds = ResolvedWakePeriodBounds;

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function wakePeriodOf(assistant: PoSessionAssistant | undefined, profilePeriodMs?: number): number {
  return assistant?.wakeMaxPeriodMs ?? assistant?.wakePeriodMs ?? profilePeriodMs ?? DEFAULT_ASSISTANT_WAKE_PERIOD_MS;
}

export function describeWake(
  assistant: PoSessionAssistant | undefined,
  profileWakeOrPeriodMs: number | WakePeriodSettings | undefined,
  deadlines: readonly WakeDeadline[],
  last?: WakeOutcomeEntry,
): WakeDescription {
  const profileWake =
    typeof profileWakeOrPeriodMs === 'number' ? { periodMs: profileWakeOrPeriodMs } : profileWakeOrPeriodMs;
  const bounds = resolveWakePeriodBounds(assistant, profileWake);
  const hasAssistantOverride =
    assistant?.wakePeriodMs !== undefined ||
    assistant?.wakeMinPeriodMs !== undefined ||
    assistant?.wakeMaxPeriodMs !== undefined;
  const hasProfileOverride =
    profileWake?.periodMs !== undefined ||
    profileWake?.minPeriodMs !== undefined ||
    profileWake?.maxPeriodMs !== undefined;
  return {
    trustedAssistant: !!assistant,
    period: {
      ms: bounds.maxPeriodMs,
      minMs: bounds.minPeriodMs,
      maxMs: bounds.maxPeriodMs,
      // po-assistant-terminology: ignore - public wake.describe period source value
      source: hasAssistantOverride ? 'bot' : hasProfileOverride ? 'profile' : 'default',
    },
    deadlines: deadlines.map(({ slot, at, origin }) => ({ slot, at, ...(origin ? { origin } : {}) })),
    ...(last ? { last } : {}),
  };
}

export function createWake(options: WakeOptions): Wake {
  const { signal, timer } = options;
  const now = options.now ?? Date.now;
  const maxEvaluationRetries = options.maxEvaluationRetries ?? DEFAULT_MAX_EVALUATION_RETRIES;
  const inflight = new Set<string | undefined>();
  const evalRetries = new Map<string, number>();
  const oppStore =
    options.opportunities && options.owner ? { store: options.opportunities, owner: options.owner } : undefined;
  let routineAdmission = false;
  let activeTurn = false;
  let pendingReconcile = false;
  let reconcileSeq = 0;
  let reconcileScheduled = false;
  /** A side-model decision is only valid until the next run starts. */
  let planning: AbortController | undefined;
  const fenceOf = (profile: ReturnType<WakeOptions['profile']>) =>
    `${profile?.generation ?? ''}|${JSON.stringify(profile?.settings?.wake ?? null)}`;
  /** The inputs the run consumed, read by the settle record's entry ids; assistant and tool output is ignored. */
  const consumed = async (session: NonNullable<ReturnType<WakeOptions['session']>>, ids: Set<string>) => {
    const inputs: (string | undefined)[] = [];
    const remaining = new Set(ids);
    let scanned = 0;
    for await (const entry of session.entriesNewestFirst({ type: 'message', limit: MAX_ENTRY_SCAN })) {
      scanned++;
      const id = String(entry['id']);
      if (remaining.delete(id)) {
        const message = record(entry['message']);
        const role = message?.['role'];
        if (role === 'user') inputs.push(undefined);
        else if (role === 'custom' && typeof message?.['customType'] === 'string') inputs.push(message['customType']);
      }
      if (!remaining.size || scanned >= MAX_ENTRY_SCAN) break;
    }
    return inputs;
  };
  const boundsOf = (assistant: PoSessionAssistant) =>
    resolveWakePeriodBounds(assistant, options.profile()?.settings?.wake);
  const horizonOf = (assistant: PoSessionAssistant) => boundsOf(assistant).maxPeriodMs;
  const liveFor = (assistant: PoSessionAssistant, fence: string) => () => {
    const current = options.trustedAssistant();
    return (
      !signal.aborted &&
      !options.profile()?.signal?.aborted &&
      fenceOf(options.profile()) === fence &&
      !!current &&
      current.wakePeriodMs === assistant.wakePeriodMs &&
      current.wakeMinPeriodMs === assistant.wakeMinPeriodMs &&
      current.wakeMaxPeriodMs === assistant.wakeMaxPeriodMs
    );
  };

  const emitWarn =
    options.warn ??
    ((message: string) =>
      Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(Effect.logWarning(message)));
  type Session = NonNullable<ReturnType<WakeOptions['session']>>;
  type Records = Extract<WakeRecordsRead, { status: 'ok' }>;
  /** Diagnostics only: a failed journal write never changes a delivery, so it resolves undefined. */
  const journal = (
    session: Session,
    kind: WakeOutcomeEntry['kind'],
    status: string,
    reason?: WakeOutcomeEntry['reason'],
  ) =>
    session
      .appendCustomEntry(WAKE_OUTCOME_TYPE, {
        at: now(),
        kind,
        status,
        ...(reason ? { reason } : {}),
      } satisfies WakeOutcomeEntry)
      .catch(() => {
        emitWarn('[po-wake] failed to write wake journal entry');
        return undefined;
      });
  const dueRecords = (read: Records) => read.records.filter((entry) => entry.due);
  /** The earliest future transition timestamp across all records (including soon -> overrun and rollover). */
  const nextDueAt = (read: Records) => {
    const at = now();
    let next: number | undefined;
    for (const { dueAt, obstacle } of read.records) {
      if (obstacle) continue; // Recovery owns its own deadline.
      if (dueAt !== undefined && dueAt > at && (next === undefined || dueAt < next)) next = dueAt;
    }
    return next;
  };
  const readSavedSetupKeys = async (session: Session): Promise<Record<string, string>> => {
    if (!session.customSnapshot) return {};
    const snapshot = await session.customSnapshot(WAKE_SETUP_TYPE);
    if (!snapshot.available) return {};
    const data = record(snapshot.entry?.['data']);
    const keys = record(data?.['keys']);
    if (!keys) return {};
    const out: Record<string, string> = {};
    for (const [source, value] of Object.entries(keys)) {
      if (typeof value === 'string') out[source] = value;
    }
    return out;
  };
  const selectIncludedSetups = (pending: readonly WakeSetupEntry[]) => {
    const included: WakeSetupEntry[] = [];
    let usedLines = 0;
    for (const entry of pending) {
      if (!entry.lines.length || usedLines + entry.lines.length > MAX_SUMMARY_LINES) continue;
      included.push(entry);
      usedLines += entry.lines.length;
    }
    return { included, usedLines };
  };
  const journalSetups = async (
    session: Session,
    savedKeys: Readonly<Record<string, string>>,
    included: readonly WakeSetupEntry[],
  ) => {
    if (!included.length || !session.appendCustomEntry) return;
    const keys = { ...savedKeys };
    for (const entry of included) keys[entry.source] = entry.key;
    await session.appendCustomEntry(WAKE_SETUP_TYPE, { keys, at: now() });
  };
  /** The pending `self` wake planned under the applied profile. A plan from another profile is dropped when it fires. */
  const heldPlan = async () => {
    const plan = await timer.planned();
    return plan && (plan.profile ?? null) === (options.profile()?.profileName ?? null) ? plan : undefined;
  };
  const reminder = (
    read: Records,
    setupLines: readonly string[],
    guidanceLines: readonly string[],
    dueLines: string[],
  ) => {
    const summaries = read.records.filter((entry) => !entry.due);
    const lines = summaries.slice(0, Math.max(0, MAX_SUMMARY_LINES - dueLines.length)).map(lineOf);
    return [
      options.profile()?.settings?.wake?.prompt ?? BUILT_IN_REMINDER,
      '',
      read.records.length
        ? `Your standing work (private, ${read.records.length} active):`
        : 'You have no active standing work.',
      ...dueLines,
      ...lines,
      ...(summaries.length > lines.length
        ? [
            `(${summaries.length - lines.length} more not shown. See tasks.active() or objectives.status() when available.)`,
          ]
        : []),
      '',
      ...GUIDANCE,
      ...setupLines,
      ...guidanceLines,
    ].join('\n');
  };
  const routineWake = async (session: Session, read: Records, live: () => boolean, preserve: boolean) => {
    const last = await session.customSnapshot!(WAKE_ROUTINE_TYPE);
    if (!last.available || !live()) return false;
    const saved = record(last.entry?.['data']);
    const due = dueRecords(read);
    // Nothing new to fire: wake again when the next record comes due, or not at all.
    const arm = async () => {
      const next = nextDueAt(read);
      if (next === undefined) await timer.cancel('routine');
      else await timer.schedule('routine', next, preserve);
      return false;
    };
    const { key, fired, pending, delivered, changed } = await routineBatch(due, saved);
    if (!live()) return false;
    if (!pending.size || fired) {
      if (changed) await session.appendCustomEntry(WAKE_ROUTINE_TYPE, { key, fired: true, delivered: [...delivered] });
      return arm();
    }
    const at = now() + ROUTINE_QUIET_MS;
    await timer.schedule('routine', at, preserve);
    if (live() && (!preserve || changed))
      await session.appendCustomEntry(WAKE_ROUTINE_TYPE, { key, at, fired: false, delivered: [...delivered] });
    return true;
  };

  const telemetryOutcomeOf = (
    result: Exclude<WakeEvaluationResult, { status: 'disabled' }>,
  ): WakeEvaluatorTelemetryOutcome => {
    if (result.status === 'act') return 'act';
    if (result.status === 'no-op' || result.status === 'unchanged') return result.status;
    if (result.status === 'superseded') return result.reason;
    if (result.reason === 'invalid_schema') return 'invalid-schema';
    if (result.reason === 'timeout') return 'timeout';
    return 'unavailable';
  };

  const withWakeSpan = <T>(
    name: WakeSpanName,
    attributes: Record<string, string | number | boolean | undefined>,
    parent: PoTraceContext | undefined,
    callback: (context?: PoTraceContext) => Promise<T> | T,
  ): Promise<T> => {
    if (!options.telemetry?.runInSpan) return Promise.resolve().then(() => callback(parent));
    return options.telemetry.runInSpan(name, attributes, callback, parent);
  };

  const recordEvaluatorOutcome = async (
    session: Session,
    slot: WakeSlot,
    result: Exclude<WakeEvaluationResult, { status: 'disabled' }>,
    durationMs: number,
    evaluationId?: string,
    traceContext?: PoTraceContext,
  ) => {
    const status = telemetryOutcomeOf(result);
    const usage = sanitizeWakeUsage(result.usage);
    const payload: WakeEvaluatorTelemetryPayload = {
      slot,
      outcome: status,
      ...(result.status === 'unavailable'
        ? { failureReason: result.reason, ...(result.failureStage ? { failureStage: result.failureStage } : {}) }
        : {}),
      durationMs: Math.max(0, result.durationMs ?? durationMs),
      turnsUsed: result.turnsUsed ?? 0,
      schemaCorrections: result.schemaCorrections ?? 0,
      freshnessRefreshes: result.freshnessRefreshes ?? 0,
      ...(usage ? { usage } : {}),
      ...(evaluationId ? { evaluationId } : {}),
      ...(traceContext ? { traceContext } : {}),
    };
    options.telemetry?.evaluator?.(payload);
    // A check that cannot run looks exactly like a quiet one from outside, so it is never only informational.
    if (status === 'unavailable')
      emitWarn('[po-wake] a ' + slot + ' check could not run (' + (payload.failureStage ?? 'unknown stage') + ')');
    const entry: WakeEvaluatorOutcomeEntry = {
      at: now(),
      kind: 'evaluator',
      ...(result.model ? { model: result.model } : {}),
      slot,
      status,
      disposition: wakeEvaluatorDisposition(payload),
      ...(payload.failureStage ? { failureStage: payload.failureStage } : {}),
      ...(payload.failureReason ? { failureReason: payload.failureReason } : {}),
      durationMs: payload.durationMs,
      turnsUsed: payload.turnsUsed,
      schemaCorrections: payload.schemaCorrections,
      freshnessRefreshes: payload.freshnessRefreshes,
      ...(usage ? { usage } : {}),
    };
    // Diagnostics only: a failed journal write never changes a delivery disposition.
    await session.appendCustomEntry(WAKE_OUTCOME_TYPE, entry).catch(() => {
      emitWarn('[po-wake] failed to write evaluator outcome journal entry');
      return undefined;
    });
  };

  const mapFailureClass = (
    reason: WakeEvaluationFailureReason,
    explicit?: OpportunityFailureClass,
  ): OpportunityFailureClass => {
    if (explicit) return explicit;
    if (reason === 'invalid_schema') return 'schema_violation';
    if (reason === 'invalid_config') return 'invalid_authority';
    return 'transient';
  };
  const clearEvalRetry = async (requestId: string) => {
    evalRetries.delete(requestId);
    if (oppStore) await oppStore.store.clearRetry(oppStore.owner, requestId, requestId);
  };
  const handleEvalUnavailable = async (
    row: WakeDeadline,
    evaluated: Pick<Extract<WakeEvaluationResult, { status: 'unavailable' }>, 'reason' | 'defer' | 'failureClass'>,
    session: Session,
    journalStatus: string,
    deferredReturn: WakeDelivery,
  ): Promise<WakeDelivery> => {
    if (oppStore) {
      const baseClass = mapFailureClass(evaluated.reason, evaluated.failureClass);
      const failureClass = evaluated.defer && baseClass === 'transient' ? 'schema_violation' : baseClass;
      const recorded = await oppStore.store.recordRetryFailure({
        owner: oppStore.owner,
        itemId: row.requestId,
        evidenceRevision: row.requestId,
        failureClass,
        now: now(),
      });
      if (!evaluated.defer && recorded.status === 'scheduled' && recorded.retry.nextAttemptAt !== null) {
        return { retry: true, nextAt: recorded.retry.nextAttemptAt };
      }
      await journal(session, row.slot, journalStatus);
      return deferredReturn;
    }
    const attempts = evalRetries.get(row.requestId) ?? 0;
    if (evaluated.defer || attempts >= maxEvaluationRetries) {
      evalRetries.delete(row.requestId);
      await journal(session, row.slot, journalStatus);
      return deferredReturn;
    }
    evalRetries.set(row.requestId, attempts + 1);
    return { retry: true };
  };
  type ReservedOpportunity = {
    readonly itemId: string;
    readonly evidenceRevision: string;
    readonly idempotencyKey: string;
    readonly reservationToken: string;
  };
  const placement = async () => wakePlacement(await options.readExecutionState().catch(() => undefined), now());
  const submitWake = async (
    session: Session,
    admission: WakeAdmission | undefined,
    message: Parameters<WakeAdmission['submit']>[0],
    key: string,
    due: boolean,
    verify?: () => Promise<boolean>,
  ) => {
    const target = await placement();
    if (signal.aborted || admission !== options.admission?.()) return;
    if (target.kind === 'defer') {
      emitWarn('[po-wake] deferred: ' + target.reason);
      return;
    }
    if (target.kind === 'scoped') {
      if (!due || !admission?.submitScoped) {
        emitWarn('[po-wake] deferred: ' + (due ? 'host_unattested' : 'unscoped_wait'));
        return;
      }
      return admission.submitScoped(message, key, target.scope, verify);
    }
    if (!admission) return session.admitMessage!(message, 'followUp', key);
    return verify ? admission.submit(message, key, verify) : admission.submit(message, key);
  };
  const reserveOpportunity = async (
    opportunity: WakeOpportunityMetadata,
  ): Promise<
    | { readonly kind: 'reserved'; readonly reserved: ReservedOpportunity }
    | { readonly kind: 'drop' }
    | { readonly kind: 'defer'; readonly nextAt?: number }
    | { readonly kind: 'retry'; readonly nextAt?: number }
  > => {
    if (!oppStore) return { kind: 'drop' };
    const identity = await deriveOpportunityIdentity({
      sessionId: oppStore.owner.sessionId,
      partitionKey: opportunity.partitionKey,
      entityIds: opportunity.entityIds,
      window: opportunity.window,
      proposedOutcome: opportunity.proposedOutcome,
      evidenceRevision: opportunity.evidenceRevision,
    });
    await oppStore.store.register({
      owner: oppStore.owner,
      itemId: identity.itemId,
      ownerPrincipal: opportunity.ownerPrincipal,
      partitionKey: identity.partitionKey,
      opportunityKey: identity.opportunityKey,
      evidenceRevision: identity.evidenceRevision,
      eligibleAt: opportunity.eligibleAt,
      ...(opportunity.expiresAt !== undefined ? { expiresAt: opportunity.expiresAt } : {}),
    });
    const target = await placement();
    const activeOrWaiting =
      target.kind === 'defer' ||
      (target.kind === 'scoped' && (!opportunity.due || !options.admission?.()?.submitScoped));
    const res = await oppStore.store.reserve({
      owner: oppStore.owner,
      itemId: identity.itemId,
      evidenceRevision: identity.evidenceRevision,
      idempotencyKey: identity.idempotencyKey,
      now: now(),
      budget: { isActiveOrWaiting: activeOrWaiting, ownerRequested: opportunity.ownerRequested === true },
    });
    if (res.status === 'reserved') {
      return {
        kind: 'reserved',
        reserved: {
          itemId: identity.itemId,
          evidenceRevision: identity.evidenceRevision,
          idempotencyKey: identity.idempotencyKey,
          reservationToken: res.reservationToken,
        },
      };
    }
    if (res.status === 'budget_exceeded' || res.status === 'snoozed') {
      return {
        kind: 'defer',
        ...(res.retryAfterAt !== undefined ? { nextAt: res.retryAfterAt } : {}),
      };
    }
    if (res.status === 'already_reserved' || res.status === 'idempotency_conflict') {
      return {
        kind: 'retry',
        ...(res.retryAfterAt !== undefined ? { nextAt: res.retryAfterAt } : {}),
      };
    }
    return { kind: 'drop' };
  };
  const releaseReserved = async (reserved: ReservedOpportunity | undefined) => {
    if (!oppStore || !reserved) return;
    await oppStore.store.releaseReservation({
      owner: oppStore.owner,
      itemId: reserved.itemId,
      reservationToken: reserved.reservationToken,
      now: now(),
    });
  };
  const finalizeSubmitted = async (reserved: ReservedOpportunity | undefined, settled: Promise<void> | undefined) => {
    if (!oppStore || !reserved) return;
    await oppStore.store.markSubmitted({
      owner: oppStore.owner,
      itemId: reserved.itemId,
      evidenceRevision: reserved.evidenceRevision,
      reservationToken: reserved.reservationToken,
      idempotencyKey: reserved.idempotencyKey,
      now: now(),
    });
    await oppStore.store.clearRetry(oppStore.owner, reserved.itemId, reserved.evidenceRevision);
    if (settled) {
      void settled
        .then(() =>
          oppStore.store.acknowledge({
            owner: oppStore.owner,
            itemId: reserved.itemId,
            evidenceRevision: reserved.evidenceRevision,
            idempotencyKey: reserved.idempotencyKey,
            now: now(),
          }),
        )
        .catch((error: unknown) => {
          emitWarn(
            `[po-wake] failed to acknowledge opportunity (${error instanceof Error ? error.name : 'UnknownError'})`,
          );
        });
    }
  };
  const reconcileOpportunities = async () => {
    if (!oppStore) return;
    const recovered = await oppStore.store.recover(oppStore.owner, now());
    for (const record of recovered.pendingAcknowledgements) {
      await oppStore.store.acknowledge({
        owner: oppStore.owner,
        itemId: record.itemId,
        evidenceRevision: record.evidenceRevision,
        ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
        now: now(),
      });
    }
  };
  /** Runs the proactive evaluator safely; unexpected errors degrade to `unavailable` without ever sending raw nudges. */
  const createEvaluationId = (): string => `wake-eval-${crypto.randomUUID()}`;
  const runEvaluator = async (
    session: Session,
    row: WakeDeadline,
    prompt: Parameters<NonNullable<WakeOptions['evaluate']>>[0]['prompt'],
    isCurrent: () => Promise<boolean>,
    evaluationId: string,
    parentContext?: PoTraceContext,
  ): Promise<WakeEvaluationResult> => {
    const startedAt = now();
    return withWakeSpan(
      WAKE_SPAN_NAME.evaluator,
      {
        'wake.kind': row.slot,
        'wake.evaluation_id': evaluationId,
      },
      parentContext,
      async (evalContext) => {
        let result: WakeEvaluationResult;
        try {
          result = await options.evaluate!({ row, prompt, signal, evaluationId, isCurrent });
        } catch (error) {
          // Unavailable is the documented fallback: the wake retries or defers, and never sends a raw nudge.
          emitWarn(
            `[po-wake] wake evaluator threw (${error instanceof Error ? error.name : 'UnknownError'}); returning unavailable`,
          );
          result = { status: 'unavailable', reason: 'unavailable', failureStage: 'dispatch' };
        }
        if (result.status !== 'disabled') {
          await recordEvaluatorOutcome(session, row.slot, result, now() - startedAt, evaluationId, evalContext);
        }
        return result;
      },
    );
  };

  /** The assistant's planned wake: no provider read and no coverage, since the assistant chose this moment itself. */
  const self = async (
    row: WakeDeadline,
    current: () => Promise<boolean>,
    session: Session,
    assistant: PoSessionAssistant,
    evaluationId: string,
    cycleContext?: PoTraceContext,
  ) => {
    const live = liveFor(assistant, fenceOf(options.profile()));
    if ((row.profile ?? null) !== (options.profile()?.profileName ?? null)) {
      await clearEvalRetry(row.requestId);
      await journal(session, 'self', 'discarded-profile');
      return {};
    }
    const prompt = row.prompt?.trim().slice(0, SELF_WAKE_MAX_PROMPT);
    if (!prompt) {
      await clearEvalRetry(row.requestId);
      return {};
    }
    if (!live() || !(await current()) || !live()) return { retry: true as const };
    const origin = row.origin ?? undefined;
    let message: {
      type: string;
      text: string;
      display: true;
      details: Record<string, unknown>;
    };
    let verifyFresh: (() => Promise<boolean>) | undefined;
    let opportunityMeta: WakeOpportunityMetadata | undefined;
    let commitCheckpoint: (() => Promise<void>) | undefined;
    let evaluatedNextDelayMs: number | undefined;
    const bounds = boundsOf(assistant);
    if (options.evaluate) {
      const isCurrent = async () =>
        live() && (row.profile ?? null) === (options.profile()?.profileName ?? null) && (await current()) && live();
      const evaluated = await runEvaluator(
        session,
        row,
        {
          slot: 'self',
          now: now(),
          timeZone: options.timeZone?.(),
          periodMs: bounds.maxPeriodMs,
          minPeriodMs: bounds.minPeriodMs,
          maxPeriodMs: bounds.maxPeriodMs,
          origin,
          selfPrompt: prompt,
          guidance: GUIDANCE,
          maxTurns: EVALUATOR_DEFAULT_MAX_TURNS,
          timeoutMs: EVALUATOR_DEFAULT_TIMEOUT_MS,
        },
        isCurrent,
        evaluationId,
        cycleContext,
      );
      // Only a reminder can be unchanged. A planned wake always gets its check.
      if (evaluated.status === 'unchanged') return { retry: true as const };
      if (evaluated.status === 'no-op') {
        await evaluated.commitCheckpoint?.();
        await clearEvalRetry(row.requestId);
        await journal(session, 'self', 'no-op');
        return {};
      }
      if (evaluated.status === 'superseded') {
        await clearEvalRetry(row.requestId);
        if (oppStore && evaluated.reason === 'revoked') {
          await oppStore.store.recordRetryFailure({
            owner: oppStore.owner,
            itemId: row.requestId,
            evidenceRevision: row.requestId,
            failureClass: 'revoked',
            now: now(),
          });
          return {};
        }
        return evaluated.reason === 'superseded' ? {} : { retry: true as const };
      }
      if (evaluated.status === 'unavailable') {
        const next = await handleEvalUnavailable(row, evaluated, session, 'eval-failed', {});
        return next.retry
          ? { retry: true as const, ...(next.nextAt !== undefined ? { nextAt: next.nextAt } : {}) }
          : {};
      }
      if (evaluated.status === 'disabled') {
        message = {
          type: WAKE_NUDGE_TYPE,
          text: [prompt, '', GUIDANCE[1]].join('\n'),
          display: true,
          details: { origin: row.origin },
        };
      } else {
        commitCheckpoint = evaluated.commitCheckpoint;
        opportunityMeta = evaluated.opportunity;
        evaluatedNextDelayMs = normalizeNextWakeMs(evaluated.decision.nextWakeMs, bounds);
        verifyFresh = async () =>
          (await isCurrent()) && (!evaluated.verifyFresh || (await evaluated.verifyFresh())) && (await isCurrent());
        message = {
          type: WAKE_NUDGE_TYPE,
          text: evaluated.decision.action,
          display: true,
          details: {
            ...(origin ? { origin } : {}),
            initiative: buildWakeInitiativeDetails('self', evaluated.decision, origin),
          },
        };
      }
    } else {
      message = {
        type: WAKE_NUDGE_TYPE,
        text: [prompt, '', GUIDANCE[1]].join('\n'),
        display: true,
        details: { origin: row.origin },
      };
    }
    if (verifyFresh && !(await verifyFresh())) return { retry: true as const };
    let reserved: ReservedOpportunity | undefined;
    if (oppStore && opportunityMeta) {
      const reservation = await reserveOpportunity(opportunityMeta);
      if (reservation.kind === 'drop') {
        await clearEvalRetry(row.requestId);
        return {};
      }
      if (reservation.kind === 'defer') {
        await clearEvalRetry(row.requestId);
        return reservation.nextAt !== undefined ? { nextAt: reservation.nextAt } : {};
      }
      if (reservation.kind === 'retry') {
        return { retry: true as const, ...(reservation.nextAt !== undefined ? { nextAt: reservation.nextAt } : {}) };
      }
      reserved = reservation.reserved;
    }
    const admissionIdempotencyKey = reserved?.idempotencyKey ?? row.requestId;
    const admission = options.admission?.();
    if (admission && verifyFresh && !(await admission.authorize())) {
      await releaseReserved(reserved);
      await clearEvalRetry(row.requestId);
      return {};
    }
    let receipt: { settled: Promise<void> } | false | void | undefined;
    try {
      receipt = await withWakeSpan<false | void | { settled: Promise<void> }>(
        WAKE_SPAN_NAME.admission,
        {
          'wake.slot': 'self',
          'wake.evaluation_id': evaluationId,
        },
        cycleContext,
        () =>
          submitWake(session, admission, message, admissionIdempotencyKey, opportunityMeta?.due === true, verifyFresh),
      );
    } catch (error) {
      await releaseReserved(reserved);
      throw error;
    }
    if (receipt === false) {
      await releaseReserved(reserved);
      await clearEvalRetry(row.requestId);
      return {};
    }
    if (!receipt) {
      await releaseReserved(reserved);
      return { retry: true as const };
    }
    await withWakeSpan(
      WAKE_SPAN_NAME.delivery,
      {
        'wake.slot': 'self',
        'wake.evaluation_id': evaluationId,
      },
      cycleContext,
      async (deliveryContext) => {
        await clearEvalRetry(row.requestId);
        await commitCheckpoint?.();
        await finalizeSubmitted(reserved, receipt.settled);
        await journal(session, 'self', 'delivered');
        options.telemetry?.delivery({
          slot: 'self',
          outcome: 'delivered',
          reason: row.origin ?? 'self',
          dueCount: 0,
          coveredCount: 0,
          fallbackSuppressed: false,
          evaluationId,
          ...(deliveryContext ? { traceContext: deliveryContext } : {}),
        });
      },
    );
    // The check-in cadence restarts from this delivery.
    if (live()) await timer.schedule('reminder', now() + (evaluatedNextDelayMs ?? bounds.maxPeriodMs));
    return { settled: receipt.settled };
  };

  const due = async (row: WakeDeadline, current: () => Promise<boolean>): Promise<WakeDelivery> => {
    const evaluationId = createEvaluationId();
    return withWakeSpan(
      WAKE_SPAN_NAME.cycle,
      {
        'wake.slot': row.slot,
        'wake.evaluation_id': evaluationId,
      },
      undefined,
      async (cycleContext): Promise<WakeDelivery> => {
        const assistant = options.trustedAssistant();
        if (!assistant || signal.aborted) return { retry: true };
        const session = options.session();
        if (!session?.admitMessage || !session.customSnapshot) return { retry: true };
        if (row.slot === 'recovery') return { retry: true };
        if (row.slot === 'self') return self(row, current, session, assistant, evaluationId, cycleContext);
        const live = liveFor(assistant, fenceOf(options.profile()));
        const bounds = boundsOf(assistant);
        const horizon = bounds.maxPeriodMs;
        const seq = reconcileSeq;
        const read = await readWakeRecords(options.providers(), now(), horizon);
        if (!live() || !(await current())) return { retry: true };
        if (read.status !== 'ok') {
          await journal(session, row.slot, 'unavailable', 'provider-unavailable');
          return { retry: true };
        }
        const routines = dueRecords(read);
        const coveredCount = read.records.filter((entry) => entry.covers).length;
        const savedSetupKeys = await readSavedSetupKeys(session);
        const pendingSetups = read.setups.filter((entry) => savedSetupKeys[entry.source] !== entry.key);
        const fallbackCovered = read.providerFallbackCovered && pendingSetups.length === 0;
        if (row.slot === 'reminder') {
          // The assistant's own plan is the next check-in; the reminder stays as its backup.
          const plan = await heldPlan();
          if (plan) return { nextAt: Math.max(now(), plan.at) + horizon };
        }
        if (read.sourceCoverage.gaps) {
          options.telemetry?.decision({
            slot: row.slot,
            outcome: 'coverage-gap',
            reason: 'provider-gap',
            dueCount: routines.length,
            coveredCount,
            sourceCoverage: read.sourceCoverage,
            fallbackSuppressed: false,
          });
        }
        if (coveredCount > 0 && !read.sourceCoverage.gaps) {
          if (row.slot === 'reminder') await journal(session, row.slot, 'covered', 'suppressed');
          options.telemetry?.decision({
            slot: row.slot,
            outcome: 'covered',
            reason: 'record-covers',
            dueCount: routines.length,
            coveredCount,
            fallbackSuppressed: false,
          });
          return { nextAt: now() + horizon };
        }
        if (row.slot === 'reminder') {
          const hasExplicitProfilePrompt = Boolean(options.profile()?.settings?.wake?.prompt?.trim());
          if (fallbackCovered && !hasExplicitProfilePrompt) {
            const next = nextDueAt(read);
            const nextAt = next !== undefined ? Math.min(next, now() + horizon) : now() + horizon;
            options.telemetry?.decision({
              slot: 'reminder',
              outcome: 'fallback-suppressed',
              reason: 'provider-fallback-covered',
              sourceCoverage: read.sourceCoverage,
              dueCount: routines.length,
              coveredCount,
              fallbackSuppressed: true,
            });
            await journal(session, row.slot, 'fallback-suppressed', 'suppressed');
            return { nextAt };
          }
        }
        const last = await session.customSnapshot(WAKE_ROUTINE_TYPE);
        if (!last.available || !live() || !(await current())) return { retry: true };
        const saved = record(last.entry?.['data']);
        const batch = await routineBatch(routines, saved);
        if (!live() || !(await current())) return { retry: true };
        if (
          saved?.['requestId'] === row.requestId ||
          (row.slot === 'routine' && (!batch.pending.size || batch.fired))
        ) {
          if (batch.changed)
            await session.appendCustomEntry(WAKE_ROUTINE_TYPE, {
              key: batch.key,
              fired: batch.fired,
              delivered: [...batch.delivered],
              requestId: saved?.['requestId'],
            });
          const next = row.slot === 'routine' ? nextDueAt(read) : now() + horizon;
          return next === undefined ? {} : { nextAt: next };
        }
        // A shorter check-in cadence must not bypass a routine's quiet period.
        if (
          row.slot === 'reminder' &&
          batch.pending.size &&
          saved?.['fired'] === false &&
          typeof saved['at'] === 'number' &&
          saved['at'] > now()
        ) {
          return { nextAt: saved['at'] + horizon };
        }
        const { included, lines } = selectLines(batch.pending);
        const { included: includedSetups, usedLines } = selectIncludedSetups(pendingSetups);
        const setupLines = includedSetups.flatMap((entry) => entry.lines);
        const guidanceLines = read.guidance.slice(0, Math.max(0, MAX_SUMMARY_LINES - usedLines));
        const text =
          row.slot === 'routine'
            ? [
                'Your routines are due:',
                ...lines,
                '',
                'Choose the next useful routine within your permissions.',
                ...setupLines,
                ...guidanceLines,
              ].join('\n')
            : reminder(read, setupLines, guidanceLines, lines);
        const remainingKey = await digest([...batch.pending.keys()].filter((key) => !included.has(key)).sort());
        const entriesCurrent = async () => {
          for (const entry of included.values()) {
            if (entry.isCurrent && !(await entry.isCurrent())) return false;
          }
          return true;
        };
        if (!(await entriesCurrent()) || !live() || !(await current()) || !live() || seq !== reconcileSeq)
          return { retry: true };
        let message: {
          type: string;
          text: string;
          display: true;
          details?: Record<string, unknown>;
        };
        let verifyFresh: (() => Promise<boolean>) | undefined;
        let opportunityMeta: WakeOpportunityMetadata | undefined;
        let commitCheckpoint: (() => Promise<void>) | undefined;
        let evaluatedNextDelayMs: number | undefined;
        if (options.evaluate) {
          const isCurrent = async () =>
            live() &&
            seq === reconcileSeq &&
            (await current()) &&
            (await entriesCurrent()) &&
            live() &&
            seq === reconcileSeq;
          const evaluated = await runEvaluator(
            session,
            row,
            {
              slot: row.slot,
              now: now(),
              timeZone: options.timeZone?.(),
              periodMs: bounds.maxPeriodMs,
              minPeriodMs: bounds.minPeriodMs,
              maxPeriodMs: bounds.maxPeriodMs,
              records: row.slot === 'routine' ? [...included.values()] : read.records,
              guidance: [...GUIDANCE, ...guidanceLines],
              setups: includedSetups,
              maxTurns: EVALUATOR_DEFAULT_MAX_TURNS,
              timeoutMs: EVALUATOR_DEFAULT_TIMEOUT_MS,
            },
            isCurrent,
            evaluationId,
            cycleContext,
          );
          if (evaluated.status === 'unchanged') {
            await journal(session, row.slot, 'unchanged', idleReason(read.records, now(), true));
            await clearEvalRetry(row.requestId);
            return { nextAt: now() + normalizeNextWakeMs(evaluated.nextDelayMs, bounds) };
          }
          if (evaluated.status === 'no-op') {
            await evaluated.commitCheckpoint?.();
            await clearEvalRetry(row.requestId);
            await journal(session, row.slot, 'no-op', idleReason(read.records, now()));
            const rawNextWakeMs = evaluated.decision.nextWakeMs;
            if (row.slot === 'routine') {
              const deferMs = isPositiveSafeInteger(rawNextWakeMs)
                ? Math.max(ROUTINE_QUIET_MS, normalizeNextWakeMs(rawNextWakeMs, bounds))
                : ROUTINE_QUIET_MS;
              const deferAt = now() + deferMs;
              if (live())
                await session.appendCustomEntry(WAKE_ROUTINE_TYPE, {
                  key: batch.key,
                  at: deferAt,
                  fired: false,
                  delivered: [...batch.delivered],
                });
              return { nextAt: deferAt };
            }
            return { nextAt: now() + normalizeNextWakeMs(rawNextWakeMs, bounds) };
          }
          if (evaluated.status === 'superseded') {
            // Each of these checks paid for a model answer, so they share the limit of checks that fail.
            if (evaluated.reason === 'superseded')
              return handleEvalUnavailable(row, { reason: 'unavailable' }, session, 'eval-deferred', {
                nextAt: now() + (row.slot === 'routine' ? ROUTINE_QUIET_MS : horizon),
              });
            await clearEvalRetry(row.requestId);
            if (oppStore && evaluated.reason === 'revoked') {
              await oppStore.store.recordRetryFailure({
                owner: oppStore.owner,
                itemId: row.requestId,
                evidenceRevision: row.requestId,
                failureClass: 'revoked',
                now: now(),
              });
              return { nextAt: now() + (row.slot === 'routine' ? ROUTINE_QUIET_MS : horizon) };
            }
            return { retry: true };
          }
          if (evaluated.status === 'unavailable') {
            return handleEvalUnavailable(row, evaluated, session, 'eval-deferred', {
              nextAt: now() + (row.slot === 'routine' ? ROUTINE_QUIET_MS : horizon),
            });
          }
          if (evaluated.status === 'disabled') {
            message = { type: WAKE_NUDGE_TYPE, text, display: true };
          } else {
            commitCheckpoint = evaluated.commitCheckpoint;
            opportunityMeta = evaluated.opportunity;
            evaluatedNextDelayMs = normalizeNextWakeMs(evaluated.decision.nextWakeMs, bounds);
            verifyFresh = async () =>
              (await isCurrent()) && (!evaluated.verifyFresh || (await evaluated.verifyFresh())) && (await isCurrent());
            message = {
              type: WAKE_NUDGE_TYPE,
              // The small model read the conversation, so its instruction comes first. The records only add their exact details.
              text:
                row.slot === 'routine'
                  ? [
                      evaluated.decision.action,
                      '',
                      'The records behind this. The instruction above comes first:',
                      ...lines,
                      ...setupLines,
                    ].join('\n')
                  : evaluated.decision.action,
              display: true,
              details: {
                initiative: buildWakeInitiativeDetails(row.slot, evaluated.decision),
              },
            };
          }
        } else {
          message = { type: WAKE_NUDGE_TYPE, text, display: true };
        }
        if (verifyFresh && !(await verifyFresh())) return { retry: true };
        let reserved: ReservedOpportunity | undefined;
        if (oppStore && opportunityMeta) {
          const reservation = await reserveOpportunity(opportunityMeta);
          if (reservation.kind === 'drop') {
            await clearEvalRetry(row.requestId);
            return { nextAt: now() + (row.slot === 'routine' ? ROUTINE_QUIET_MS : horizon) };
          }
          if (reservation.kind === 'defer') {
            await clearEvalRetry(row.requestId);
            return { nextAt: reservation.nextAt ?? now() + (row.slot === 'routine' ? ROUTINE_QUIET_MS : horizon) };
          }
          if (reservation.kind === 'retry') {
            return { retry: true, ...(reservation.nextAt !== undefined ? { nextAt: reservation.nextAt } : {}) };
          }
          reserved = reservation.reserved;
        }
        const admissionIdempotencyKey = reserved?.idempotencyKey ?? row.requestId;
        routineAdmission = row.slot === 'routine';
        let receipt: { settled: Promise<void> } | false | void | undefined;
        try {
          const admission = options.admission?.();
          if (admission && verifyFresh && !(await admission.authorize())) {
            await releaseReserved(reserved);
            await clearEvalRetry(row.requestId);
            return {};
          }
          try {
            receipt = await withWakeSpan<false | void | { settled: Promise<void> }>(
              WAKE_SPAN_NAME.admission,
              {
                'wake.slot': row.slot,
                'wake.evaluation_id': evaluationId,
              },
              cycleContext,
              () =>
                submitWake(
                  session,
                  admission,
                  message,
                  admissionIdempotencyKey,
                  opportunityMeta?.due === true,
                  verifyFresh,
                ),
            );
          } catch (error) {
            await releaseReserved(reserved);
            throw error;
          }
          if (receipt === false) {
            await releaseReserved(reserved);
            await clearEvalRetry(row.requestId);
            return {};
          }
          if (!receipt) {
            await releaseReserved(reserved);
            return { retry: true };
          }
          const settledReceipt = receipt;
          await withWakeSpan(
            WAKE_SPAN_NAME.delivery,
            {
              'wake.slot': row.slot,
              'wake.evaluation_id': evaluationId,
            },
            cycleContext,
            async (deliveryContext) => {
              await clearEvalRetry(row.requestId);
              await commitCheckpoint?.();
              await finalizeSubmitted(reserved, settledReceipt.settled);
              if (included.size || batch.changed) {
                const receiptData = {
                  key: remainingKey,
                  at: now(),
                  fired: true,
                  requestId: row.requestId,
                  delivered: [...batch.delivered, ...included.keys()],
                };
                const awaitingAck = [...included].filter(([, entry]) => entry.delivered).map(([key]) => key);
                if (awaitingAck.length) {
                  await session.appendCustomEntry(WAKE_ROUTINE_TYPE, { ...receiptData, awaitingAck });
                  for (const entry of included.values()) await entry.delivered?.();
                }
                await session.appendCustomEntry(WAKE_ROUTINE_TYPE, receiptData);
              }
              await journalSetups(session, savedSetupKeys, includedSetups);
              await journal(session, row.slot, 'delivered');
              options.telemetry?.delivery({
                slot: row.slot,
                outcome: 'delivered',
                reason: includedSetups.length ? 'with-setup' : 'due',
                dueCount: routines.length,
                coveredCount,
                fallbackSuppressed: false,
                evaluationId,
                ...(deliveryContext ? { traceContext: deliveryContext } : {}),
              });
            },
          );
          if (row.slot === 'routine') {
            const next = nextDueAt(read);
            return { ...(next === undefined ? {} : { nextAt: next }), settled: receipt.settled };
          }
        } finally {
          routineAdmission = false;
        }
        return { nextAt: now() + (evaluatedNextDelayMs ?? horizon), settled: receipt.settled };
      },
    );
  };

  /** Fire and forget: a failure, a newer settle or a profile change leaves only the delayed reminder. */
  const startPlanner = (
    { model, thinkingLevel }: WakePlannerSettings & { model: string },
    completion: NonNullable<ReturnType<WakeOptions['completion']>>,
    session: Session,
    read: Records,
    settledId: string,
    live: () => boolean,
    periodMs: number,
  ) => {
    planning?.abort();
    const controller = new AbortController();
    planning = controller;
    const stop = AbortSignal.any([controller.signal, signal]);
    const profile = options.profile()?.profileName ?? null;
    const attempt = async () => {
      const decision = await planWake({
        model,
        thinkingLevel,
        execution: { session, ...completion },
        lines: read.records.slice(0, MAX_SUMMARY_LINES).map(lineOf),
        periodMs,
        timeZone: options.timeZone?.(),
        now: now(),
        signal: stop,
        timeoutMs: options.plannerTimeoutMs,
        authorize: async () => (!options.admission?.() || (await options.admission()!.authorize())) && live(),
      });
      if (decision.kind !== 'schedule') return decision.kind;
      const latest = await session.customSnapshot!(AGENT_SETTLED_ENTRY_TYPE);
      if (stop.aborted || !live() || record(latest.entry?.['data'])?.['runId'] !== settledId) return 'stale';
      const written = await timer.plan({
        at: now() + decision.delayMs,
        prompt: decision.prompt,
        origin: 'model',
        profile,
      });
      return written ? 'planned' : 'agent-plan';
    };
    void attempt()
      .catch(() => (stop.aborted ? 'stale' : 'failed'))
      .then((status) => {
        if (planning === controller) planning = undefined;
        options.telemetry?.planner({
          slot: 'planner',
          outcome: status,
          reason: 'side-model',
          dueCount: dueRecords(read).length,
          coveredCount: read.records.filter((entry) => entry.covers).length,
          fallbackSuppressed: false,
        });
        return journal(session, 'planner', status);
      });
  };

  const triggerReconcile = () => {
    if (reconcileScheduled || signal.aborted || activeTurn || inflight.size > 0 || !pendingReconcile) return;
    reconcileScheduled = true;
    queueMicrotask(() => {
      reconcileScheduled = false;
      if (signal.aborted || activeTurn || inflight.size > 0 || !pendingReconcile) return;
      if (options.requestReconcile) options.requestReconcile();
      else void reconcileDeadlines();
    });
  };

  const reconcileDeadlines = async (): Promise<WakeOutcome> => {
    if (signal.aborted) return 'fenced';
    if (activeTurn || inflight.size > 0) {
      pendingReconcile = true;
      return 'deferred';
    }
    const assistant = options.trustedAssistant();
    // po-assistant-terminology: ignore - public settle status value
    if (!assistant) return 'not-bot';
    const session = options.session();
    if (!session?.customSnapshot) return 'unavailable';
    const live = liveFor(assistant, fenceOf(options.profile()));
    if (!live()) return 'fenced';
    const seq = reconcileSeq;
    pendingReconcile = false;
    try {
      const read = await readWakeRecords(options.providers(), now(), horizonOf(assistant));
      if (read.status !== 'ok') return 'unavailable';
      if (seq !== reconcileSeq || activeTurn || inflight.size > 0 || signal.aborted || !live()) {
        pendingReconcile = true;
        return 'fenced';
      }
      await routineWake(
        session,
        read,
        () => live() && seq === reconcileSeq && !activeTurn && inflight.size === 0,
        false,
      );
      return 'deferred';
    } finally {
      if (pendingReconcile && !activeTurn && inflight.size === 0 && !signal.aborted) triggerReconcile();
    }
  };

  const run = async (runId?: string): Promise<WakeOutcome> => {
    if (runId !== undefined) planning?.abort();
    if (signal.aborted) return 'fenced';
    const assistant = options.trustedAssistant();
    // po-assistant-terminology: ignore - public settle status value
    if (!assistant) return 'not-bot';
    const session = options.session();
    if (!session?.admitMessage || !session.customSnapshot) return 'unavailable';
    const settled = await session.customSnapshot(AGENT_SETTLED_ENTRY_TYPE);
    const saved = record(settled.entry?.['data']);
    const settledId = typeof saved?.['runId'] === 'string' ? saved['runId'] : undefined;
    const ids = saved?.['entryIds'];
    if (!settled.available) return 'unavailable';
    if (runId !== undefined && (runId !== settledId || !Array.isArray(ids) || !ids.length)) return 'no-record';
    if (settledId && (!Array.isArray(ids) || !ids.every((entryId) => typeof entryId === 'string'))) return 'no-record';
    const live = liveFor(assistant, fenceOf(options.profile()));
    const horizon = horizonOf(assistant);
    if (!live()) return 'fenced';
    // Recovery installs a missing deadline, never postpones an overdue one.
    await timer.schedule('reminder', now() + horizon, true);
    if (inflight.has(settledId)) return 'duplicate';
    inflight.add(settledId);
    let seq = reconcileSeq;
    try {
      const inputs = await consumed(session, new Set((ids ?? []) as string[]));
      if (settledId && !inputs.length) return 'no-input';
      const nudgeOnly = inputs.length > 0 && inputs.every(isNudge);
      const passiveOnly =
        inputs.length > 0 && inputs.every((type) => isNudge(type) || type === LEGACY_PASSIVE_NOTICE_TYPE);
      // A model plan only lasts until the next real input.
      if (runId !== undefined && !passiveOnly) await timer.dropModelPlan();
      const plan = await heldPlan();
      seq = reconcileSeq;
      pendingReconcile = false;
      const read = await readWakeRecords(options.providers(), now(), horizon);
      if (read.status !== 'ok') {
        if (runId !== undefined && !passiveOnly && live())
          await timer.schedule('reminder', Math.max(now(), plan?.at ?? 0) + horizon);
        return 'unavailable';
      }
      const savedSetupKeys = await readSavedSetupKeys(session);
      const pendingSetups = read.setups.filter((entry) => savedSetupKeys[entry.source] !== entry.key);
      const fallbackCovered = read.providerFallbackCovered && pendingSetups.length === 0;
      const hasExplicitProfilePrompt = Boolean(options.profile()?.settings?.wake?.prompt?.trim());
      if (fallbackCovered && !hasExplicitProfilePrompt && !plan) {
        if (live()) await timer.cancel('reminder');
      } else if (runId !== undefined && !passiveOnly && live()) {
        await timer.schedule('reminder', Math.max(now(), plan?.at ?? 0) + horizon);
      }
      const routinesCover = await routineWake(session, read, () => live() && seq === reconcileSeq, runId === undefined);
      const coveredCount = read.records.filter((entry) => entry.covers).length;
      if (nudgeOnly) return 'nudge-only';
      if (passiveOnly) return 'passive-only';
      if (plan) return 'planned';
      if (routinesCover || (coveredCount > 0 && !read.sourceCoverage.gaps) || fallbackCovered) {
        options.telemetry?.decision({
          slot: 'reminder',
          outcome: 'covered',
          reason: fallbackCovered ? 'provider-fallback-covered' : routinesCover ? 'routine-armed' : 'record-covers',
          dueCount: dueRecords(read).length,
          coveredCount,
          sourceCoverage: read.sourceCoverage,
          fallbackSuppressed: fallbackCovered,
        });
        return 'covered';
      }
      // Reopening restores timers, not a new planner call or a pre-upgrade check-in.
      if (runId === undefined) return 'deferred';
      if (!live()) return 'fenced';
      const latest = await session.customSnapshot(AGENT_SETTLED_ENTRY_TYPE);
      if (!latest.available || record(latest.entry?.['data'])?.['runId'] !== runId || !live()) return 'fenced';
      const completion = options.completion();
      const current = completion?.model;
      const host = (await options.planner?.()) ?? {};
      const model = host.model ?? (current && `${current.provider}/${current.id}`);
      if (!completion || !model) return 'deferred';
      if (!live()) return 'fenced';
      startPlanner({ model, thinkingLevel: host.thinkingLevel }, completion, session, read, runId, live, horizon);
      return 'planning';
    } finally {
      inflight.delete(settledId);
      if (inflight.size === 0 && !activeTurn && !signal.aborted && (pendingReconcile || seq !== reconcileSeq)) {
        pendingReconcile = true;
        triggerReconcile();
      }
    }
  };

  return {
    due,
    settled: async (event) => {
      if (typeof event.runId === 'string' && event.runId && event.aborted !== true) return run(event.runId);
      pendingReconcile = true;
      await reconcileDeadlines();
      return 'no-record';
    },
    recover: async () => {
      await reconcileOpportunities();
      return run();
    },
    started: async () => {
      planning?.abort();
      const session = options.session();
      if (signal.aborted || !options.trustedAssistant() || !session?.customSnapshot || !session.appendCustomEntry)
        return;
      const last = await session.customSnapshot(WAKE_ROUTINE_TYPE);
      const saved = record(last.entry?.['data']);
      if (!last.available || saved?.['fired'] === true) return;
      const at = saved?.['at'];
      if (saved?.['fired'] !== false && typeof at === 'number' && at <= now()) return;
      // Recovery can install a routine before its journal record exists.
      // The current routine admission, if any, is fenced by its durable request ID.
      if (routineAdmission) return;
      await timer.cancel('routine');
      if (typeof at === 'number')
        await session.appendCustomEntry(WAKE_ROUTINE_TYPE, { delivered: saved?.['delivered'] });
    },
    turnStarted: () => {
      activeTurn = true;
      reconcileSeq++;
    },
    turnEnded: () => {
      activeTurn = false;
      if (pendingReconcile && inflight.size === 0 && !signal.aborted) triggerReconcile();
    },
    resetTurnState: () => {
      activeTurn = false;
      reconcileSeq++;
    },
    notifyChanged: () => {
      reconcileSeq++;
      pendingReconcile = true;
      if (!activeTurn && inflight.size === 0 && !signal.aborted) triggerReconcile();
    },
    reconcileDeadlines,
    onProfilePeriodChanged: async () => {
      if (signal.aborted) return;
      const assistant = options.trustedAssistant();
      if (
        !assistant ||
        assistant.wakePeriodMs !== undefined ||
        assistant.wakeMinPeriodMs !== undefined ||
        assistant.wakeMaxPeriodMs !== undefined
      )
        return;
      const horizon = horizonOf(assistant);
      const existing = (await timer.deadlines?.())?.find((entry) => entry.slot === 'reminder');
      if (existing && existing.at <= now()) return;
      const plan = await heldPlan();
      await timer.schedule('reminder', Math.max(now(), plan?.at ?? 0) + horizon, false);
    },
  };
}
