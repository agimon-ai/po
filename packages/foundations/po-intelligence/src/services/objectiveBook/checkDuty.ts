import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { Context, Effect, References } from 'effect';

import { sameMeaning } from './numbers';
import { keyText } from './rows';
import type { BookObjective, ObjectiveBook, ObjectiveBookStatus, ObjectiveKey } from './type';

const HOUR = 3_600_000;
const EVERY = HOUR;
/** However long the period, a number is due at least this often. */
const LONGEST_QUIET = 7 * 24 * HOUR;

type Chart = Pick<PoPositionsService, 'list' | 'route' | 'registerInboxSource' | 'onChanged'>;

/** Something a person would otherwise find by auditing the numbers. */
export interface ObjectiveFinding {
  /** Stays the same while nothing changes, so a position hears about it once. */
  readonly id: string;
  readonly revision: number;
  readonly key: ObjectiveKey;
  /** Gap: its children together aim lower than it does. Missing and old: nobody has proved a recent number. */
  readonly kind: 'gap' | 'missing' | 'old';
}

const TITLE: Record<ObjectiveFinding['kind'], string> = {
  gap: 'Children do not cover the target',
  missing: 'No proven number yet',
  old: 'The number is old',
};

export interface CheckDutyOptions {
  readonly book: Pick<ObjectiveBook, 'list' | 'status' | 'rules' | 'measurements' | 'onChanged'>;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

function gapOf(parent: BookObjective, objectives: readonly BookObjective[]): ObjectiveFinding | undefined {
  const id = keyText(parent.key);
  const covered = objectives
    .filter((child) => child.parent !== undefined && keyText(child.parent) === id && sameMeaning(parent, child))
    .reduce((sum, child) => sum + child.target - child.startValue, parent.startValue);
  if (covered >= parent.target) return undefined;
  return { id: ['gap', id, covered].join(':'), revision: parent.revision, key: parent.key, kind: 'gap' };
}

/** A number is due by the middle of its period, so there is still time to act on it. */
function quietOf(status: ObjectiveBookStatus, measuredNow: boolean, now: number): ObjectiveFinding | undefined {
  const { objective, period, lastProvenAt } = status;
  if (status.met || now >= period.end) return undefined;
  const start = Math.max(period.start, objective.createdAt);
  const limit = Math.min((period.end - (objective.window === undefined ? start : period.start)) / 2, LONGEST_QUIET);
  const base = { revision: objective.revision, key: objective.key };
  const id = [keyText(objective.key), period.start].join(':');
  if (lastProvenAt === undefined)
    return now - start < limit ? undefined : { ...base, id: 'missing:' + id, kind: 'missing' };
  // A source that finds the same number saves nothing new, so the time of its last reading says nothing.
  if (measuredNow || now - lastProvenAt < limit) return undefined;
  return { ...base, id: ['old', id, lastProvenAt].join(':'), kind: 'old' };
}

/** Undefined means the owner is responsible. */
function responsibleFor({ key, kind }: ObjectiveFinding, chart: Chart): string | undefined {
  if (key.ownerType === 'organization') return undefined;
  if (key.ownerType === 'workspace')
    return chart.list().find(({ workspaceId, role }) => workspaceId === key.ownerId && role === 'lead')?.id;
  // The position that split a target fixes the split. A quiet report is its supervisor's to follow up.
  if (kind === 'gap') return key.ownerId;
  return chart.route(key.ownerId).steps.find(({ positionId }) => positionId !== undefined)?.positionId;
}

/** Looks for numbers that need someone, once an hour and after a change. It uses no model and no assistant. */
export function createCheckDuty(options: CheckDutyOptions) {
  const { book } = options;
  const now = options.now ?? Date.now;
  const listeners = new Set<() => void>();
  let findings: readonly ObjectiveFinding[] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requested = false;
  let disposed = false;
  let running: Promise<void> | undefined;

  const look = async (): Promise<readonly ObjectiveFinding[] | undefined> => {
    const { rules } = await book.rules({ scopeType: 'organization', scopeId: 'org' });
    if (rules.paused) return undefined;
    const objectives = (await book.list()).filter(({ retired }) => !retired);
    if (objectives.length === 0) return undefined;
    const shared = new Set((await book.measurements.shared()).map(({ key }) => keyText(key)));
    const found: ObjectiveFinding[] = [];
    for (const objective of objectives) {
      if (disposed) return [];
      const measuredNow = shared.has(keyText(objective.key)) && !book.measurements.isUnreadable(objective.key);
      const finding =
        objective.numberSource === 'children'
          ? gapOf(objective, objectives)
          : quietOf(await book.status(objective.key), measuredNow, now());
      if (finding) found.push(finding);
    }
    return found;
  };
  const run = async () => {
    while (requested && !disposed) {
      requested = false;
      const before = JSON.stringify(findings);
      let repeat = true;
      try {
        const result = await look();
        repeat = result !== undefined;
        findings = result ?? [];
      } catch (error) {
        if (disposed) return;
        findings = undefined;
        try {
          options.onError(error);
        } catch {
          // The host stops taking notices before it runs cleanup. A lost notice must not end this duty.
          Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
            Effect.logWarning('[po-intelligence] An objective check failed and could not be reported.'),
          );
        }
      }
      if (disposed) return;
      clearTimeout(timer);
      if (repeat) {
        timer = setTimeout(request, EVERY);
        timer.unref?.();
      }
      if (JSON.stringify(findings) !== before) for (const listener of listeners) listener();
    }
  };
  function request() {
    if (disposed) return;
    requested = true;
    running ??= run().finally(() => {
      running = undefined;
      if (requested) request();
    });
  }
  const idle = () => running ?? Promise.resolve();
  const stopBook = book.onChanged(request);
  request();

  return {
    request,
    idle,
    /** Everything found, including what only the owner can fix. Undefined when the last look failed. */
    async findings() {
      await idle();
      return findings;
    },
    /** Follows one chart. The returned function stops following it. */
    follow(chart: Chart): () => void {
      const source = chart.registerInboxSource({
        id: 'objective-checks',
        async openFor(position) {
          await idle();
          if (findings === undefined) throw new Error('Objectives could not be checked.');
          return findings
            .filter((finding) => responsibleFor(finding, chart) === position.id)
            .map(({ id, revision, key, kind }) => ({
              id,
              revision,
              kind: 'report' as const,
              title: TITLE[kind] + ': ' + key.objectiveId,
            }));
        },
      });
      const tell = () => source.changed();
      listeners.add(tell);
      return () => {
        listeners.delete(tell);
        source.dispose();
      };
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      stopBook();
    },
  };
}
