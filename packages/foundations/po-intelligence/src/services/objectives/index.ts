import { Check } from 'typebox/value';

import { ObjectiveReportSchema, ObjectiveStatusSchema, type ObjectiveReport } from '../../schemas/objectives';
import { objectivePeriod } from '../objectivePeriod';
import { createObjectiveReceiptIndex, OBJECTIVE_JOURNAL_TYPE, objectiveProfileDigest, sha256 } from './receiptIndex';
import type {
  ObjectiveOptions,
  ObjectiveProgress,
  ObjectiveReceipt,
  ObjectiveService,
  ObjectiveStatus,
  ProfileObjective,
} from './type';

export { createObjectiveReceiptIndex, OBJECTIVE_JOURNAL_TYPE, objectiveProfileDigest, sha256 } from './receiptIndex';

const digest = (...parts: unknown[]) => sha256(JSON.stringify(parts), 'base64url');

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
  }
  return Object.freeze(value);
}

function definition(profile: string, def: ProfileObjective, at: number) {
  const { start, end } = objectivePeriod(def, at);
  const windowId = start + ':' + end;
  const definitionToken = digest(
    profile,
    def.id,
    def.measure,
    def.unit,
    def.target,
    def.doneCondition,
    def.requiredEvidence,
    def.deadline,
    def.window?.period,
    def.window?.timeZone,
    windowId,
  );
  return { ...def, start, end, windowId, definitionToken };
}

function sameReport(a: ObjectiveReceipt, b: ObjectiveReport) {
  return (
    a.runId === b.runId &&
    a.actual === b.actual &&
    a.evidenceRef === b.evidenceRef &&
    a.corrects === b.corrects &&
    a.objectiveId === b.objectiveId &&
    a.window === b.window &&
    a.definitionToken === b.definitionToken
  );
}

interface CachedStatus {
  readonly conversationId: string;
  readonly selectionSignal: AbortSignal;
  readonly profileName: string | undefined;
  readonly generation: number | undefined;
  readonly playbookHash: string | undefined;
  readonly selectionKey: string;
  /** Earliest window end strictly greater than evaluation time, or Infinity if none can roll over. */
  readonly nextRolloverAt: number;
  readonly status: ObjectiveStatus;
}

export function createObjectives(options: ObjectiveOptions): ObjectiveService {
  const listeners = new Set<() => void>();
  const receiptIndex = options.receiptIndex ?? createObjectiveReceiptIndex();
  const watchedSelectionSignals = new WeakSet<AbortSignal>();
  let cachedStatus: CachedStatus | undefined;
  let tail = Promise.resolve();

  function notifyListeners() {
    for (const notify of listeners) {
      try {
        notify();
      } catch (error) {
        // The receipt is durable. Report the failure and keep notifying other listeners.
        options.onNotificationFailure(error);
      }
    }
  }

  function watchSelectionSignal(signal: AbortSignal) {
    if (watchedSelectionSignals.has(signal)) return;
    watchedSelectionSignals.add(signal);
    signal.addEventListener(
      'abort',
      () => {
        if (cachedStatus?.selectionSignal === signal) {
          cachedStatus = undefined;
        }
        notifyListeners();
      },
      { once: true },
    );
  }

  function capture() {
    const session = options.session(),
      conversation = session?.conversationId;
    const selection = options.applied();
    if (
      !options.active() ||
      !selection ||
      selection.signal.aborted ||
      !session ||
      !conversation ||
      !session.entriesNewestFirst
    )
      throw new Error('Assistant objective history or applied profile unavailable.');
    watchSelectionSignal(selection.signal);
    const defs = selection.profileName ? (selection.settings?.objectives ?? []) : [];
    const profile = objectiveProfileDigest(options.workspaceId, options.sessionId, selection.profileName);
    const selectionKey = digest(profile, selection.playbookHash, defs);
    const check = () => {
      const live = options.applied();
      if (
        !options.active() ||
        selection.signal.aborted ||
        !live ||
        live.signal.aborted ||
        live.signal !== selection.signal ||
        live.profileName !== selection.profileName ||
        options.session()?.conversationId !== conversation
      )
        throw new Error('Assistant, profile or conversation changed. Refresh objectives.status().');
    };
    async function readReceipts(): Promise<readonly ObjectiveReceipt[]> {
      const receipts = await receiptIndex.read(session!, conversation!, profile);
      check();
      return receipts;
    }
    return { session, conversation, selection, defs, profile, selectionKey, check, readReceipts };
  }

  async function status(input: { runId?: string } = {}): Promise<ObjectiveStatus> {
    if (!Check(ObjectiveStatusSchema, input)) throw new Error('Expected optional runId.');
    const { conversation, selection, profile, defs, selectionKey, readReceipts, check } = capture();
    const now = options.now();

    if (
      input.runId === undefined &&
      cachedStatus !== undefined &&
      cachedStatus.conversationId === conversation &&
      cachedStatus.selectionSignal === selection.signal &&
      cachedStatus.profileName === selection.profileName &&
      cachedStatus.generation === selection.generation &&
      cachedStatus.playbookHash === selection.playbookHash &&
      cachedStatus.selectionKey === selectionKey &&
      now < cachedStatus.nextRolloverAt
    ) {
      return cachedStatus.status;
    }

    const current = defs.map((d) => definition(profile, d, now));
    const progress = new Map(current.map((d) => [d.definitionToken, { actual: 0, late: false }]));
    const replaced = new Set<string>();
    let receipt: ObjectiveReceipt | undefined;
    const since = current.reduce((min, d) => Math.min(min, d.start), Infinity);

    if (current.length || input.runId) {
      const receipts = await readReceipts();
      const lowerBound = input.runId ? 0 : since;
      for (const item of receipts) {
        if (item.recordedAt < lowerBound) break;
        if (item.runId === input.runId && !receipt) receipt = item;
        if (receipt && item.recordedAt < since) break;
        const totals = progress.get(item.definitionToken);
        if (!totals) continue;
        if (item.corrects) replaced.add(item.corrects);
        if (replaced.has(item.receiptId)) continue;
        if (item.late) totals.late = true;
        else totals.actual += item.actual;
      }
    }
    check();

    const objectives: ObjectiveProgress[] = current.map((d) => {
      const { actual, late } = progress.get(d.definitionToken)!;
      const met = actual >= d.target;
      const gap = met
        ? ''
        : now >= d.end
          ? late
            ? 'missed deadline; late evidence'
            : 'missed deadline'
          : d.target - actual + ' ' + d.unit + ' require evidence';
      return { ...d, actual, met, gap };
    });

    const computed = deepFreeze(
      structuredClone({
        selectionKey,
        profileName: selection.profileName,
        objectives,
        ...(receipt ? { receipt } : {}),
      }),
    );

    if (input.runId === undefined) {
      const nextRolloverAt = current.reduce((min, d) => (d.end > now ? Math.min(min, d.end) : min), Infinity);
      cachedStatus = {
        conversationId: conversation,
        selectionSignal: selection.signal,
        profileName: selection.profileName,
        generation: selection.generation,
        playbookHash: selection.playbookHash,
        selectionKey,
        nextRolloverAt,
        status: computed,
      };
    }

    return computed;
  }

  async function commit(c: ReturnType<typeof capture>, input: ObjectiveReport, signal?: AbortSignal) {
    c.check();
    signal?.throwIfAborted();
    const receiptId = digest(c.profile, input.objectiveId, input.definitionToken, input.window, input.runId);
    const replaced = new Set<string>();
    let original: ObjectiveReceipt | undefined,
      duplicate = false;
    const start = Number(input.window.split(':')[0]);
    const receipts = await c.readReceipts();
    for (const item of receipts) {
      if (item.recordedAt < start) break;
      if (item.receiptId === receiptId) {
        c.check();
        signal?.throwIfAborted();
        if (!sameReport(item, input)) throw new Error('Conflicting objective run retry. Inspect the original receipt.');
        return structuredClone(item);
      }
      if (
        item.definitionToken !== input.definitionToken ||
        item.window !== input.window ||
        item.objectiveId !== input.objectiveId
      )
        continue;
      if (item.corrects) replaced.add(item.corrects);
      if (replaced.has(item.receiptId)) continue;
      if (item.receiptId === input.corrects) original = item;
      else if (item.evidenceRef === input.evidenceRef) duplicate = true;
    }
    c.check();
    signal?.throwIfAborted();
    const now = options.now();
    const def = c.selection.profileName
      ? options.applied()?.settings?.objectives?.find((d) => d.id === input.objectiveId)
      : undefined;
    const bound =
      def && Number.isSafeInteger(start) && start >= 0 && start <= now ? definition(c.profile, def, start) : undefined;
    if (!bound || bound.windowId !== input.window || bound.definitionToken !== input.definitionToken)
      return { stale: true as const, current: await status() };
    if (input.corrects && !original)
      throw new Error('Correction requires a current receipt ID in this definition and window.');
    if (duplicate) throw new Error('Evidence already documented. Correct the existing receipt instead.');
    if (!c.session.appendCustomEntryOnce) throw new Error('Durable recording unavailable. No credit granted.');
    const receipt: ObjectiveReceipt = { ...input, receiptId, recordedAt: now, late: now >= bound.end };
    const id = await c.session.appendCustomEntryOnce(
      OBJECTIVE_JOURNAL_TYPE,
      { profile: c.profile, receipt },
      'objective:' + receiptId,
      c.conversation,
    );
    if (!id) throw new Error('Recording uncertain. Inspect objectives.status({runId}) before retrying.');
    receiptIndex.append(c.conversation, c.profile, receipt);
    cachedStatus = undefined;
    c.check();
    notifyListeners();
    return structuredClone(receipt);
  }

  return {
    status,
    async record(input, signal) {
      if (!Check(ObjectiveReportSchema, input) || !Number.isFinite(input.actual))
        throw new Error('Invalid objective report. Supply a distinct evidence reference and nonnegative contribution.');
      const copy = structuredClone(input),
        c = capture();
      const work = tail.then(() => commit(c, copy, signal));
      tail = work.then(
        () => undefined,
        () => undefined,
      );
      return work;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
