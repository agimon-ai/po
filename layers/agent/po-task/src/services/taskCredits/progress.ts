import type { AssistantProgressInput, AssistantTaskProgress } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { addDays, localDay, timeboxWindow } from '../../models/timebox';
import type { TaskProjection } from '../taskProjection';
import { netCompletions } from '../taskStore/completions';

type Owner = Pick<AssistantProgressInput, 'workspaceId' | 'sessionId' | 'positionId' | 'tenureId'>;
type Snapshot = Owner & { project(): TaskProjection };
type Reader = () => Snapshot | undefined;
export const TaskProgressReaders = defineServiceContract<{ attach(reader: Reader): () => void }>()(
  'po/task/progress/readers',
  {
    scope: 'host',
    description: 'Attach live session task projections for owner progress reads.',
  },
);

const key = ({ workspaceId, sessionId, positionId, tenureId }: Owner) =>
  JSON.stringify([workspaceId, sessionId, positionId, tenureId]);

function aggregate(graph: TaskProjection, input: AssistantProgressInput): AssistantTaskProgress {
  const { asOf, timeZone } = input;
  const day = localDay(asOf, timeZone);
  const monday = addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
  const today = { completedTasks: 0, verifiedRoutineCredits: 0 };
  const thisWeek = { ...today };
  let coverage = graph.coverage;
  const count = (at: string, owner: Partial<Owner>, field: keyof typeof today) => {
    const instant = Date.parse(at);
    if (!Number.isFinite(instant)) {
      coverage = 'partial';
      return;
    }
    if (instant > asOf) return;
    const date = localDay(instant, timeZone);
    if (date < monday) return;
    if (!owner.workspaceId || !owner.sessionId || !owner.positionId || !owner.tenureId) {
      coverage = 'partial';
      return;
    }
    if (key(owner as Owner) !== key(input)) return;
    thisWeek[field]++;
    if (date === day) today[field]++;
  };
  const events = graph.document.completionEvents ?? [];
  const completions = events.some((e) => Date.parse(e.occurredAt) > asOf)
    ? netCompletions(events.filter((e) => Date.parse(e.occurredAt) <= asOf))
    : graph.completions;
  for (const event of completions) count(event.occurredAt, event, 'completedTasks');
  const evidence = new Set<string>();
  for (const task of graph.document.tasks) {
    for (const credit of task.credits ?? []) {
      if (!credit.evidenceHashes.length || credit.evidenceHashes.some((hash) => evidence.has(hash))) continue;
      for (const hash of credit.evidenceHashes) evidence.add(hash);
      count(credit.completedAt, credit.origin ?? {}, 'verifiedRoutineCredits');
    }
  }
  let awaitingReturn = 0,
    overdue = 0;
  const delegationSummaries: { taskId: string; state: string; title: string }[] = [];
  for (const task of graph.active) {
    const obligations = (task.outcomeObligations ?? []).filter(
      (item) => !['verified', 'cancelled', 'reassigned'].includes(item.state),
    );
    const waiting = obligations.some((item) => item.state === 'awaiting_return');
    const running = task.delegation?.state === 'running' || task.delegation?.state === 'requested';
    if (waiting || running) awaitingReturn++;
    if (
      obligations.some((item) => Date.parse(item.dueAt ?? item.followUpAt) <= asOf) ||
      (task.timebox && timeboxWindow(task.timebox, asOf).counter > 1)
    )
      overdue++;
    const state =
      obligations.find((item) => item.state === 'review_ready')?.state ??
      obligations[0]?.state ??
      (running ? task.delegation?.state : undefined);
    if (state && delegationSummaries.length < 20)
      delegationSummaries.push({ taskId: String(task.id), state, title: task.subject.slice(0, 128) });
  }
  return {
    coverage,
    today,
    thisWeek,
    inProgress: graph.summary.inProgress,
    awaitingReturn,
    overdue,
    delegationSummaries,
  };
}

/** No filesystem or DB reads. Ambiguous registrations fail closed during session replacement. */
export function taskProgressReaders() {
  const readers = new Set<Reader>();
  return {
    attach(reader: Reader) {
      readers.add(reader);
      return () => {
        readers.delete(reader);
      };
    },
    read(inputs: readonly AssistantProgressInput[]) {
      const snapshots = new Map<string, Snapshot | undefined>();
      for (const read of readers) {
        const snapshot = read();
        if (!snapshot) continue;
        const id = key(snapshot);
        snapshots.set(id, snapshots.has(id) ? undefined : snapshot);
      }
      return inputs.map((input) => {
        try {
          if (
            !input.live ||
            !input.current() ||
            input.authorityPartition !== JSON.stringify([input.workspaceId, input.sessionId])
          )
            return;
          const snapshot = snapshots.get(key(input));
          if (!snapshot) return;
          const result = aggregate(snapshot.project(), input);
          return input.current() ? result : undefined;
        } catch {
          return undefined;
        }
      });
    },
  };
}
