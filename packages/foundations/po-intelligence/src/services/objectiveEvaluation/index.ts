import { objectiveReference, PROFILE_APPROVAL } from '../objectiveBook/reference';
import type { ObjectiveBookStatus } from '../objectiveBook/type';
import { sha256 } from '../objectives/receiptIndex';
import type { ObjectiveService, ObjectiveStatus } from '../objectives/type';
import type {
  ObjectiveEvaluationBook,
  ObjectiveEvaluationGap,
  ObjectiveGaps,
  PoObjectiveEvaluationService,
} from './type';

export {
  PO_OBJECTIVE_EVALUATION_CONTRACT,
  type ObjectiveEvaluationGap,
  type ObjectiveGaps,
  type PoObjectiveEvaluationService,
} from './type';

const compact = (value: string): string => value.replace(/\s+/gu, ' ').slice(0, 80);

const MISSING_INSTRUCTION =
  'Ask the person for the missing criterion. Only propose playbook-backed definitions with evidence, inspection and reversal steps. Do not execute.';

const GAP_INSTRUCTION =
  'Check objectives.status(). Reconcile evidence before the next authorized step. Respect stops, approvals and blockers. For recurring gaps propose a reversible playbook change with evidence and inspection steps, never install it.';

const BOOK_INSTRUCTION =
  'Check objectives.book(). Claim only results with evidence. Respect stops, approvals and blockers. To change a target or method, propose it with objectives.propose().';

/** Profile copies are left out, because the profile already reports them. */
const ownedByBook = ({ objective }: ObjectiveBookStatus): boolean =>
  objective.approvedBy !== PROFILE_APPROVAL && !objective.retired;

function bookGap({ objective, period, value, state }: ObjectiveBookStatus): ObjectiveEvaluationGap {
  const objectiveId = objectiveReference(objective.key);
  const definitionToken = 'revision:' + String(objective.revision);
  const gap =
    value !== undefined
      ? String(objective.target - value) + ' ' + objective.unit + ' to go'
      : state === 'unavailable'
        ? 'number unavailable'
        : 'no proven result yet';
  const key = sha256(
    JSON.stringify([objectiveId, definitionToken, value ?? null, gap, period.start, period.end]),
    'hex',
  );
  const line =
    compact(objective.measure) + ' · ' + String(value ?? '?') + '/' + String(objective.target) + ' · ' + compact(gap);
  return Object.freeze({
    key,
    line,
    text: line + ' [' + key.slice(0, 16) + '] ' + BOOK_INSTRUCTION,
    objectiveId,
    definitionToken,
    ...(value === undefined ? {} : { actual: value }),
    target: objective.target,
    gap,
    start: period.start,
    end: period.end,
  });
}

export function deriveObjectiveEvaluationGaps(status: ObjectiveStatus): readonly ObjectiveEvaluationGap[] {
  const missing: 'profile' | 'objectives' | undefined = !status.profileName
    ? 'profile'
    : !status.objectives.length
      ? 'objectives'
      : undefined;

  if (missing) {
    const key = sha256(
      JSON.stringify([status.selectionKey, 'missing', missing, 0, 'not configured', undefined, undefined]),
      'hex',
    );
    const line = `Missing assistant ${missing}`;
    const text = `${line} [${key.slice(0, 16)}] ${MISSING_INSTRUCTION}`;
    return Object.freeze([
      Object.freeze({
        key,
        line,
        text,
        objectiveId: missing,
        definitionToken: 'missing',
        actual: 0,
        target: 0,
        gap: 'not configured',
        missing,
      }),
    ]);
  }

  const unmet = status.objectives.filter((row) => !row.met);
  return Object.freeze(
    unmet.map((row) => {
      const key = sha256(
        JSON.stringify([undefined, row.definitionToken, row.id, row.actual, row.gap, row.start, row.end]),
        'hex',
      );
      const line = `${compact(row.id)} · ${row.actual}/${row.target} · ${compact(row.gap)}`;
      const text = `${line} [${key.slice(0, 16)}] ${GAP_INSTRUCTION}`;
      return Object.freeze({
        key,
        line,
        text,
        objectiveId: row.id,
        definitionToken: row.definitionToken,
        windowId: row.windowId,
        actual: row.actual,
        target: row.target,
        gap: row.gap,
        start: row.start,
        end: row.end,
      });
    }),
  );
}

export interface MutableObjectiveEvaluation extends PoObjectiveEvaluationService {
  /** Binds or clears the active session ObjectiveService and its book, forwarding invalidation events. */
  setService(service: ObjectiveService | undefined, book?: ObjectiveEvaluationBook): void;
  /** Tears down all listeners and clears the bound service. */
  dispose(): void;
}

/**
 * Session-scoped `po/objective-evaluation` implementation.
 * Wraps the active `ObjectiveService` (which may activate/deactivate across assistant
 * designation changes) and caches derived gaps per frozen `ObjectiveStatus` reference.
 */
export function createObjectiveEvaluation(
  initialService?: ObjectiveService,
  onListenerError?: (error: unknown) => void,
): MutableObjectiveEvaluation {
  const listeners = new Set<() => void>();
  let activeService: ObjectiveService | undefined;
  let activeBook: ObjectiveEvaluationBook | undefined;
  let unsubscribeActive: (() => void) | undefined;
  let cachedForStatus: ObjectiveStatus | undefined;
  let cachedBookKeys: string | undefined;
  let cachedGaps: ObjectiveGaps | undefined;

  const notify = (): void => {
    cachedForStatus = undefined;
    cachedGaps = undefined;
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        onListenerError?.(error);
      }
    }
  };

  const setService = (service: ObjectiveService | undefined, book?: ObjectiveEvaluationBook): void => {
    if (activeService === service) return;
    unsubscribeActive?.();
    unsubscribeActive = undefined;
    activeService = service;
    activeBook = service && book;
    if (service) {
      const stops = [service.subscribe(notify), activeBook?.onChanged(notify)];
      unsubscribeActive = () => {
        for (const stop of stops) stop?.();
      };
    }
    notify();
  };

  if (initialService) {
    setService(initialService);
  }

  return {
    async status(input?: { runId?: string }): Promise<ObjectiveStatus | undefined> {
      const service = activeService;
      if (!service) return undefined;
      try {
        return await service.status(input);
      } catch {
        return undefined;
      }
    },

    async gaps(): Promise<ObjectiveGaps> {
      const service = activeService;
      if (!service) return { state: 'unavailable', reason: 'inactive' };
      let current: ObjectiveStatus;
      let inBook: readonly ObjectiveBookStatus[] = [];
      try {
        current = await service.status();
        const own = await activeBook?.own();
        // Without its storage or chart the position's objectives are unknown, not met.
        if (own?.available === false && own.reason !== 'no-position')
          return { state: 'unavailable', reason: 'unreadable' };
        if (own?.available) inBook = own.objectives.filter(ownedByBook);
      } catch {
        return { state: 'unavailable', reason: 'unreadable' };
      }
      // The seat or profile may have changed while these reads ran.
      if (service !== activeService) return { state: 'unavailable', reason: 'inactive' };
      const bookGaps = inBook.filter(({ met }) => !met).map(bookGap);
      const bookKeys = JSON.stringify([inBook.length > 0, ...bookGaps.map(({ key }) => key)]);
      if (cachedForStatus === current && cachedBookKeys === bookKeys && cachedGaps !== undefined) {
        return cachedGaps;
      }
      const fromProfile = deriveObjectiveEvaluationGaps(current).filter(
        ({ missing }) => missing !== 'objectives' || inBook.length === 0,
      );
      const computed = Object.freeze({ state: 'known' as const, gaps: Object.freeze([...fromProfile, ...bookGaps]) });
      cachedForStatus = current;
      cachedBookKeys = bookKeys;
      cachedGaps = computed;
      return computed;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setService,

    dispose(): void {
      unsubscribeActive?.();
      unsubscribeActive = undefined;
      activeService = undefined;
      activeBook = undefined;
      cachedForStatus = undefined;
      cachedGaps = undefined;
      listeners.clear();
    },
  };
}
