/**
 * `formatContent` is the only channel the model reads, so these assertions are
 * string-exact on purpose: the copy must not drift without a test noticing.
 */

import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, translateMessage } from '@agimon-ai/po-core/locale';
import { PO_SERVER_SCOPE_CONTRACT, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { applyTaskMutation, type Op } from '../src/exports/storeReducer';
import { emptyDocument, type TaskDocument, type TaskItemMutation } from '../src/exports/storeTypes';
import {
  formatAssignmentResults,
  formatContent,
  formatUpsertFailureText,
  MSG_UPSERT_PARTIAL,
} from '../src/exports/toolResponseEnvelope';
import tasksCommand from '../src/extensions/workspaces/sessions/(backend)/command/tasks.server';
import taskRoot from '../src/extensions/workspaces/sessions/(backend)/root.server';

const NOW = '2026-07-31T00:00:00.000Z';

function upsert(document: TaskDocument, tasks: TaskItemMutation[]): { document: TaskDocument; op: Op } {
  return applyTaskMutation(document, 'upsert', { tasks }, NOW);
}

function render(document: TaskDocument, tasks: TaskItemMutation[]): string {
  const result = upsert(document, tasks);
  return formatContent(result.op, result.document);
}

describe('formatAssignmentResults', () => {
  it('summarizes an all-success fan-out once instead of repeating manager boilerplate', () => {
    expect(
      formatAssignmentResults([
        { index: 0, id: 1, agent: 'architect', ok: true, message: 'verbose runtime message' },
        { index: 1, id: 2, agent: 'reviewer', ok: true, message: 'another verbose runtime message' },
      ]),
    ).toBe(
      [
        'Assigned 2/2 tasks.',
        '- [0] Delegated #1 to architect',
        '- [1] Delegated #2 to reviewer',
        '',
        'All assignments are running independently in the background. Continue non-overlapping work, or end your turn.',
      ].join('\n'),
    );
  });
});

describe('formatContent upsert', () => {
  it('renders a single create as one bare line', () => {
    expect(render(emptyDocument(), [{ subject: 'Wire up auth guard' }])).toBe(
      'Created #1: Wire up auth guard (pending)',
    );
  });

  it('renders a single update as one bare line', () => {
    const seeded = upsert(emptyDocument(), [{ subject: 'a' }, { subject: 'b' }]);

    expect(render(seeded.document, [{ id: 1, status: 'in_progress' }])).toBe('Updated #1 (pending -> in_progress)');
  });

  it('renders a no-op update as an explicit no change', () => {
    const seeded = upsert(emptyDocument(), [{ subject: 'a' }, { subject: 'b' }]);

    expect(render(seeded.document, [{ id: 1, status: 'pending' }])).toBe(
      'No change: #1 already matches the requested values (status: pending)',
    );
  });

  it('nudges once per batch crossing a cleanup threshold while work remains', () => {
    const done = { subject: 'Done', status: 'completed' } as const;
    const seed = upsert(emptyDocument(), [{ subject: 'Open' }, ...Array(19).fill(done)]);
    expect(formatContent(seed.op, seed.document)).not.toContain('Task cleanup');
    const twenty = upsert(seed.document, [done]);
    expect(formatContent(twenty.op, twenty.document)).toContain('Task cleanup checkpoint: 20 completed');
    expect(render(twenty.document, [{ id: 1, subject: 'Still open' }])).not.toContain('Task cleanup');
    expect(render(twenty.document, [done])).not.toContain('Task cleanup');
    expect(render(twenty.document, Array(21).fill(done))).toContain('Task cleanup checkpoint: 41 completed');
    expect(render(seed.document, [{ id: 1, status: 'completed' }])).not.toContain('Task cleanup');
  });

  it('appends the clear nudge once when the last entry completes the list', () => {
    const seeded = upsert(emptyDocument(), [{ subject: 'a' }, { subject: 'b' }]);

    const rendered = render(seeded.document, [
      { id: 1, status: 'completed' },
      { id: 2, status: 'completed' },
    ]);

    expect(rendered).toBe(
      [
        'Upsert applied 2/2 entries.',
        '- [0] Updated #1 (pending -> completed)',
        '- [1] Updated #2 (pending -> completed)',
        'All tasks are completed. Review the full task list once more, then clear the task list. Standing tasks stay on the list.',
      ].join('\n'),
    );
  });

  it('renders an all-success batch with a header and per-entry lines', () => {
    const rendered = render(emptyDocument(), [
      { ref: 'api', subject: 'Design the API' },
      { subject: 'Implement the API', blockedBy: ['api'] },
    ]);

    expect(rendered).toBe(
      [
        'Upsert applied 2/2 entries.',
        '- [0] Created #1 (ref "api"): Design the API (pending)',
        '- [1] Created #2: Implement the API (pending); blocked by #1',
      ].join('\n'),
    );
  });

  it('renders a mixed batch with the failure and the retry steering', () => {
    const rendered = render(emptyDocument(), [{ subject: 'a' }, { id: 99, status: 'completed' }]);

    expect(rendered).toBe(
      [
        'Upsert applied 1/2 entries; 1 failed.',
        '- [0] Created #1: a (pending)',
        '- [1] Failed #99: #99 not found',
        '',
        MSG_UPSERT_PARTIAL,
      ].join('\n'),
    );
  });

  it('tells the model a corrected retry is safe rather than warning it off', () => {
    expect(MSG_UPSERT_PARTIAL).toContain('a corrected retry is safe');
    expect(MSG_UPSERT_PARTIAL).toContain('an entry without an id creates a second task');
  });
});

describe('formatContent read and lifecycle actions', () => {
  const board: TaskDocument = {
    version: 1,
    rev: 4,
    nextId: 5,
    tasks: [
      { id: 1, subject: 'Design', status: 'completed' },
      {
        id: 2,
        subject: 'Build',
        status: 'in_progress',
        activeForm: 'writing the reducer',
        blockedBy: [1],
        owner: 'impl',
        description: 'Long-form brief',
        delegation: { requestId: 'r1', agent: 'impl', state: 'running', model: 'sonnet' },
      },
      { id: 3, subject: 'Gone', status: 'deleted' },
      {
        id: 4,
        subject: 'Review',
        status: 'failed',
        delegation: {
          requestId: 'r2',
          agent: 'reviewer',
          state: 'cancelled',
          result: { status: 'error', error: 'timed out', output: 'partial', outputPath: '/tmp/out.md' },
        },
      },
    ],
  };

  it('renders a list, hiding tombstones and marking blockers and delegates', () => {
    const rendered = formatContent({ kind: 'list', includeDeleted: false }, board);

    expect(rendered).toBe(
      [
        '[completed] #1 Design',
        '[in_progress] #2 Build (writing the reducer) [impl] ⛓ #1',
        // A cancelled delegation is not an owner, so no agent chip.
        '[failed] #4 Review',
      ].join('\n'),
    );
  });

  it('includes tombstones when asked', () => {
    const rendered = formatContent({ kind: 'list', includeDeleted: true }, board);

    expect(rendered).toContain('[deleted] #3 Gone');
  });

  it('filters a list by status', () => {
    expect(formatContent({ kind: 'list', includeDeleted: false, statusFilter: 'completed' }, board)).toBe(
      '[completed] #1 Design',
    );
  });

  it('says so when a list has nothing to show', () => {
    expect(formatContent({ kind: 'list', includeDeleted: false }, emptyDocument())).toBe('No tasks');
  });

  it('renders a get with every optional detail and the inverse blocks edge', () => {
    expect(formatContent({ kind: 'get', task: board.tasks[1] }, board)).toBe(
      [
        '#2 [in_progress] Build',
        '  description: Long-form brief',
        '  activeForm: writing the reducer',
        '  blockedBy: #1',
        '  owner: impl',
        '  delegated to: impl (running)',
        '  model: sonnet',
      ].join('\n'),
    );
  });

  it('renders a get for a task that blocks another, with its delegation result', () => {
    expect(formatContent({ kind: 'get', task: board.tasks[0] }, board)).toBe(
      ['#1 [completed] Design', '  blocks: #2'].join('\n'),
    );
    expect(formatContent({ kind: 'get', task: board.tasks[3] }, board)).toBe(
      [
        '#4 [failed] Review',
        '  delegated to: reviewer (cancelled)',
        '  error: timed out',
        '  output file: /tmp/out.md',
        '  output: partial',
      ].join('\n'),
    );
  });

  it('renders delete, clear and error', () => {
    expect(formatContent({ kind: 'delete', id: 3, subject: 'Gone' }, board)).toBe('Deleted #3: Gone');
    expect(formatContent({ kind: 'clear', count: 4 }, board)).toBe('Closed task list (cleared 4 tasks)');
    expect(formatContent({ kind: 'clear', count: 4, kept: 2 }, board)).toBe(
      'Closed task list (cleared 4 tasks; kept 2 standing tasks)',
    );
    expect(formatContent({ kind: 'error', code: 'task_not_found', message: '#9 not found' }, board)).toBe(
      'Error: #9 not found',
    );
  });
});

describe('formatContent standing tasks', () => {
  function routineBoard(): TaskDocument {
    let document = upsert(emptyDocument(), [
      { subject: 'Check inbox', timebox: { window: '1d', target: 1 } },
      { subject: 'Ship it' },
    ]).document;
    document = upsert(document, [{ id: 1, status: 'in_progress' }]).document;
    return document;
  }

  it('reports a recorded run without an all-complete nudge from the routine', () => {
    const board = upsert(routineBoard(), [{ id: 2, status: 'completed' }]).document;

    expect(render(board, [{ id: 1, status: 'completed' }])).toBe(
      'Recorded a run of standing task #1 (back to pending)',
    );
  });

  it('marks routines and their history in list and get', () => {
    const board = upsert(routineBoard(), [{ id: 1, status: 'completed' }]).document;

    expect(formatContent({ kind: 'list', includeDeleted: false }, board)).toBe(
      [
        '[pending] #1 Check inbox (standing 1 per 1d, 0/1 this window, 1 left, 1 total, last 2026-07-31T00:00:00.000Z)',
        '[pending] #2 Ship it',
      ].join('\n'),
    );
    expect(formatContent({ kind: 'get', task: board.tasks[0] }, board)).toBe(
      [
        '#1 [pending] Check inbox',
        '  standing 1 per 1d, 0/1 this window, 1 left, 1 total, last 2026-07-31T00:00:00.000Z',
      ].join('\n'),
    );
  });
});

describe('formatUpsertFailureText', () => {
  it('reduces a single failed entry to its own message', () => {
    const result = upsert(emptyDocument(), [{ id: 99, status: 'completed' }]);

    expect(formatUpsertFailureText(result.op as Extract<Op, { kind: 'upsert' }>)).toBe('#99 not found');
  });

  it('lists every entry and says nothing was committed', () => {
    const seeded = upsert(emptyDocument(), [{ subject: 'a' }]);

    const result = upsert(seeded.document, [{ id: 1 }, { id: 99, status: 'completed' }]);

    expect(formatUpsertFailureText(result.op as Extract<Op, { kind: 'upsert' }>)).toBe(
      [
        'no entry was applied.',
        '- [0] Failed #1: nothing to change: provide at least one of subject, description, activeForm, status, owner, metadata, timebox, addBlockedBy, or removeBlockedBy',
        '- [1] Failed #99: #99 not found',
        'No task changed, so the whole call can be resent once corrected.',
      ].join('\n'),
    );
  });
});

it.each(['en', 'zh-CN'])('separates the /tasks human presenter from model output (%s)', async (locale) => {
  let document = upsert(emptyDocument(), [{ subject: 'Exact task title' }]).document;
  const notify = vi.fn();
  const services: Record<string, unknown> = {
    [PO_PERSON_LOCALE_CONTRACT.name]: { read: () => locale },
    [PO_LANG_CONTRACT.name]: {
      t: (_locale: string, key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
        translateMessage({ 'zh-CN': { 'task.command.pending': '待处理' } }, locale, key, fallback, vars),
    },
  };
  const scope = { resolve: (contract: { name: string }) => services[contract.name] } as unknown as PoServerScopeService;
  const root = {
    maxTasks: 100,
    store: {
      get snapshot() {
        return document;
      },
      readFresh: async () => document,
      mutate: async (mutation: (value: TaskDocument) => { document?: TaskDocument; value: unknown }) => {
        const next = mutation(document);
        document = next.document ?? document;
        return { document, value: next.value };
      },
    },
  } as unknown as Context.Service.Shape<typeof taskRoot.tag>;
  const command = Effect.runSync(
    Effect.provide(
      tasksCommand.make,
      Context.make(taskRoot.tag, root).pipe(Context.add(PO_SERVER_SCOPE_CONTRACT, scope)),
    ),
  );
  await command.execute('', { client: { notify } } as never);
  expect(notify).toHaveBeenCalledWith({
    body: locale === 'zh-CN' ? '[待处理] #1 Exact task title' : '[pending] #1 Exact task title',
    level: 'info',
  });
  expect(formatContent({ kind: 'list', includeDeleted: false }, document)).toBe('[pending] #1 Exact task title');
});
