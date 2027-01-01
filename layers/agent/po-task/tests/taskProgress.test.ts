import { expect, it, vi } from 'vitest';

import { emptyDocument, type TaskCompletionEvent, type TaskDocument } from '../src/models/task';
import { taskProgressReaders } from '../src/services/taskCredits/progress';
import { projectTasks } from '../src/services/taskProjection';
import { recordCompletions } from '../src/services/taskStore/completions';

const owner = { workspaceId: 'w', sessionId: 's', positionId: 'p', tenureId: '2' };
const input = {
  ...owner,
  authorityPartition: JSON.stringify(['w', 's']),
  live: true,
  current: () => true,
  timeZone: 'Australia/Sydney',
  asOf: Date.parse('2026-04-05T13:59:59Z'),
};
const event = (taskId: number, occurredAt: string): TaskCompletionEvent => ({
  ...owner,
  taskId,
  occurredAt,
  transitionId: String(taskId),
  kind: 'task_completed',
});
function fixture(document: TaskDocument) {
  const service = taskProgressReaders();
  const project = vi.fn(() => projectTasks(document, 'g'));
  const reader = vi.fn(() => ({ ...owner, project }));
  const detach = service.attach(reader);
  return { service, reader, project, detach };
}

it.each([
  ['2026-04-05T13:59:59Z', '2026-04-04T13:00:00Z', '2026-03-29T13:00:00Z'],
  ['2026-10-04T12:59:59Z', '2026-10-03T14:00:00Z', '2026-09-27T14:00:00Z'],
])(
  'uses local midnight and Monday across DST at %s, retaining deletes and netting reopens as of the snapshot',
  (at, midnight, monday) => {
    const asOf = Date.parse(at);
    const before = (time: string) => new Date(Date.parse(time) - 1).toISOString();
    const { service } = fixture({
      ...emptyDocument(),
      completionEvents: [
        event(1, midnight),
        event(2, before(midnight)),
        event(3, monday),
        event(4, before(monday)),
        event(5, midnight),
        { ...event(5, at), kind: 'task_reopened' },
        { ...event(6, at), tenureId: '1' },
        event(7, new Date(asOf + 1).toISOString()),
        { ...event(1, new Date(asOf + 1).toISOString()), kind: 'task_reopened' },
      ],
    });
    expect(service.read([{ ...input, asOf }])).toMatchObject([
      { coverage: 'complete', today: { completedTasks: 1 }, thisWeek: { completedTasks: 3 } },
    ]);
  },
);

it('freezes verified credits at commit, ignoring duplicates and legacy attribution rather than guessing from edits', () => {
  const completedAt = new Date(input.asOf).toISOString();
  const credit = { definition: 'd', startedAt: completedAt, completedAt, evidenceHashes: ['a', 'b'] };
  const doc = emptyDocument();
  const committed = recordCompletions(
    doc,
    { ...doc, tasks: [{ id: 1, status: 'pending', subject: 'routine', credits: [credit] }] },
    () => owner,
  );
  const edited = recordCompletions(committed, structuredClone(committed), () => ({ ...owner, tenureId: '3' }));
  expect(edited.tasks[0]?.credits?.[0]?.origin).toEqual(owner);
  edited.tasks[0]!.credits!.push({ ...credit, evidenceHashes: ['b', 'a'] }, { ...credit, evidenceHashes: ['c'] });
  edited.tasks.push({ id: 2, status: 'completed', subject: 'legacy', updatedAt: completedAt });
  const { service } = fixture(edited);
  expect(service.read([input])).toMatchObject([
    { coverage: 'partial', today: { completedTasks: 0, verifiedRoutineCredits: 1 } },
  ]);
});

it('reads once per registration, rejects ambiguous, revoked or stale bindings and returns only safe summaries', () => {
  const { service, reader, project, detach } = fixture({
    ...emptyDocument(),
    completionEvents: [],
    tasks: [
      {
        id: 1,
        status: 'in_progress',
        subject: 'review',
        description: 'private',
        outcomeObligations: [
          {
            obligationId: 'o',
            dispatchKey: 'k',
            kind: 'network_ask',
            state: 'awaiting_return',
            deliveryState: 'admitted',
            expectedOutcome: 'private',
            followUpAt: '2026-04-01T00:00:00Z',
            updatedAt: '2026-03-30T00:00:00Z',
            createdAt: '2026-03-30T00:00:00Z',
          },
        ],
      },
    ],
  });
  const rows = service.read([
    input,
    { ...input, tenureId: '3' },
    { ...input, authorityPartition: 'other' },
    { ...input, live: false },
  ]);
  expect(reader).toHaveBeenCalledTimes(1);
  expect(project).toHaveBeenCalledTimes(1);
  expect(rows.slice(1)).toEqual([undefined, undefined, undefined]);
  expect(rows[0]).toMatchObject({
    inProgress: 1,
    awaitingReturn: 1,
    overdue: 1,
    delegationSummaries: [{ taskId: '1', title: 'review', state: 'awaiting_return' }],
  });
  expect(JSON.stringify(rows)).not.toContain('private');
  expect(
    service.read([
      { ...input, current: vi.fn(() => false).mockReturnValueOnce(true) },
      { ...input, timeZone: 'invalid' },
    ]),
  ).toEqual([undefined, undefined]);
  const stop = service.attach(() => reader());
  expect(service.read([input])).toEqual([undefined]);
  stop();
  detach();
  expect(service.read([input])).toEqual([undefined]);
});
