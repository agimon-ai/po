import { describe, expect, it } from 'vitest';

import { railWork } from '../../src/web/services/railSteps';
import type { WebTemplateRailSession } from '../../src/web/types/template';

function row(id: string, extra: Partial<WebTemplateRailSession> = {}): WebTemplateRailSession {
  return {
    id,
    name: id,
    ordinal: 0,
    active: false,
    nested: extra.parentId !== undefined,
    status: 'running',
    awaitingInput: false,
    restarting: false,
    pendingSetups: [],
    ...extra,
  };
}

const step = (id: string, parentId: string, extra: Partial<WebTemplateRailSession> = {}) =>
  row(id, { parentId, provenance: 'workflow', ...extra });

/** A step of a known run. */
const runStep = (
  id: string,
  parentId: string,
  runId: string,
  job: string,
  extra: Partial<WebTemplateRailSession> = {},
) => step(id, parentId, { workflowStep: { runId, workflow: `flow ${runId}`, job, step: `${job} step` }, ...extra });

const ids = (rows: readonly WebTemplateRailSession[]) => rows.map((entry) => entry.id);

describe('railWork', () => {
  it('lists only top-level rows and leaves a session without descendants alone', () => {
    const { sessions, work, ownerOf } = railWork([row('a'), step('s', 'a'), row('b'), step('lost', 'gone')]);
    expect(ids(sessions)).toEqual(['a', 'b', 'lost']);
    expect([...work.keys()]).toEqual(['a']);
    expect(ownerOf.get('s')).toBe('a');
  });

  it('counts workflows and sub sessions, not steps', () => {
    const result = railWork([
      row('nell'),
      runStep('draft', 'nell', 'r1', 'draft', { awaitingInput: true }),
      runStep('images', 'nell', 'r2', 'images', { running: true }),
      runStep('captions', 'nell', 'r2', 'captions', { running: true }),
      row('fork', { parentId: 'nell', provenance: 'worktree', status: 'idle', running: false }),
    ]).work.get('nell')!;
    expect(result).toMatchObject({ workflows: 2, subSessions: 1, waiting: 1, running: 1, failed: 0, active: false });
    expect(result.entries.map(({ kind, name }) => [kind, name])).toEqual([
      ['workflow', 'flow r1'],
      ['workflow', 'flow r2'],
      ['session', 'fork'],
    ]);
  });

  it('shows a sequential workflow as one row with its current step', () => {
    const [entry] = railWork([row('nell'), runStep('draft', 'nell', 'r1', 'review')]).work.get('nell')!.entries;
    expect(entry).toMatchObject({ name: 'flow r1', current: 'review step', children: [] });
    expect(entry!.session.id).toBe('draft');
  });

  it('keeps two runs of one workflow apart', () => {
    const same = { workflow: 'Blog post', job: 'write', step: 'write' };
    const { entries } = railWork([
      row('nell'),
      step('one', 'nell', { workflowStep: { runId: 'r1', ...same } }),
      step('two', 'nell', { workflowStep: { runId: 'r2', ...same } }),
    ]).work.get('nell')!;
    expect(entries.map(({ name }) => name)).toEqual(['Blog post', 'Blog post']);
  });

  it('puts spawned jobs under the parent job and speaks for the ones still going', () => {
    const child = (id: string, extra: Partial<WebTemplateRailSession>) =>
      step(id, 'nell', {
        workflowStep: { runId: 'r1', workflow: 'Social', job: id, step: 'work', parentJob: 'write' },
        ...extra,
      });
    const [entry] = railWork([
      row('nell'),
      runStep('lead', 'nell', 'r1', 'write', { running: true }),
      child('images', { running: true }),
      child('captions', { statusTone: 'failed' }),
    ]).work.get('nell')!.entries;
    expect(entry).toMatchObject({ current: 'write step', state: 'running' });
    expect(entry!.children.map(({ name }) => name)).toEqual(['images', 'captions']);
    expect(entry!.session.id).toBe('lead');
    expect(entry!.status.id).toBe('lead');
  });

  it('gives jobs that run side by side a line each, with spawned jobs after their parent', () => {
    const [entry] = railWork([
      row('nell'),
      runStep('a', 'nell', 'r1', 'a'),
      runStep('b', 'nell', 'r1', 'b'),
      step('a1', 'nell', {
        workflowStep: { runId: 'r1', workflow: 'x', job: 'a1', step: 's', parentJob: 'a' },
      }),
    ]).work.get('nell')!.entries;
    expect(entry!.current).toBeUndefined();
    expect(entry!.children.map(({ name }) => name)).toEqual(['a', 'a1', 'b']);
  });

  it('collects steps under the workflow session that runs them, in any order', () => {
    const flow = row('flow', { parentId: 'nell', provenance: 'workflow-session', status: 'idle', running: false });
    for (const rows of [
      [row('nell'), flow, runStep('s', 'flow', 'r1', 'build')],
      [runStep('s', 'flow', 'r1', 'build'), flow, row('nell')],
    ]) {
      const result = railWork(rows).work.get('nell')!;
      expect(result.workflows).toBe(1);
      expect(result.entries[0]).toMatchObject({ key: 'flow', name: 'flow', current: 'build step', within: false });
      expect(result.entries[0]!.session.id).toBe('flow');
    }
  });

  it("lets a workflow session's own question outrank its running steps", () => {
    const flow = row('flow', { parentId: 'nell', provenance: 'workflow-session', awaitingInput: true });
    const [entry] = railWork([row('nell'), flow, runStep('s', 'flow', 'r1', 'build')]).work.get('nell')!.entries;
    expect(entry).toMatchObject({ state: 'waiting' });
    expect(entry!.status.id).toBe('flow');
  });

  it("keeps a sub session's own workflow right below it", () => {
    const { entries } = railWork([
      row('nell'),
      row('tree', { parentId: 'nell', provenance: 'worktree' }),
      row('other', { parentId: 'nell', provenance: 'worktree' }),
      runStep('s', 'tree', 'r1', 'build'),
    ]).work.get('nell')!;
    expect(entries.map(({ name, within }) => [name, within])).toEqual([
      ['tree', false],
      ['flow r1', true],
      ['other', false],
    ]);
  });

  it('lists a step that names no run as a sub session', () => {
    const result = railWork([row('nell'), step('old', 'nell')]).work.get('nell')!;
    expect(result).toMatchObject({ workflows: 0, subSessions: 1 });
  });

  it('leaves out workflows that failed or finished, however they are reported', () => {
    const quiet = { status: 'idle', running: false };
    const flow = (id: string, extra: Partial<WebTemplateRailSession>) =>
      row(id, { parentId: 'nell', provenance: 'workflow-session', ...quiet, ...extra });
    const { sessions, work, ownerOf } = railWork([
      row('nell'),
      runStep('done', 'nell', 'r1', 'a', quiet),
      runStep('broken', 'nell', 'r2', 'a', { ...quiet, statusTone: 'failed' }),
      flow('finished', {}),
      // A failed run raises attention on its own session, which is not a question.
      flow('failed', { status: 'workflow failed · a', awaitingInput: true, waitingCount: 1 }),
    ]);
    expect(ids(sessions)).toEqual(['nell']);
    expect(work.has('nell')).toBe(false);
    expect(ownerOf.get('failed')).toBe('nell');
  });

  it('ignores a failed run an earlier host still reports', () => {
    const workflows = [
      { runId: 'r1', name: 'Blog post', state: 'failed' },
    ] as unknown as WebTemplateRailSession['workflows'];
    expect(railWork([row('nell', { workflows })]).work.has('nell')).toBe(false);
  });

  it('keeps a sub session when the workflow above it is no longer listed', () => {
    const result = railWork([
      row('nell'),
      row('flow', { parentId: 'nell', provenance: 'workflow-session', status: 'idle', running: false }),
      row('tree', { parentId: 'flow', provenance: 'worktree', status: 'idle', running: false }),
    ]).work.get('nell')!;
    expect(result).toMatchObject({ workflows: 0, subSessions: 1 });
    expect(result.entries[0]).toMatchObject({ name: 'tree', within: false });
  });

  it('lists a run with no step session yet, opening the session that launched it', () => {
    const run = { runId: 'r1', name: 'Blog post', state: 'running' as const, job: 'draft' };
    const result = railWork([row('simon', { active: true, workflows: [run] })]).work.get('simon')!;
    expect(result).toMatchObject({ workflows: 1, running: 1, active: false });
    expect(result.entries[0]).toMatchObject({
      name: 'Blog post',
      current: 'draft',
      run: true,
      session: { id: 'simon' },
    });
  });

  it('never lists a run twice, and keeps it while its steps are quiet', () => {
    const run = { runId: 'r1', name: 'flow r1', state: 'running' as const };
    const quiet = { status: 'idle', running: false };
    const [entry, ...rest] = railWork([
      row('nell', { workflows: [run] }),
      runStep('s', 'nell', 'r1', 'a', quiet),
    ]).work.get('nell')!.entries;
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ state: 'running', session: { id: 's' } });
    const flow = row('flow', { parentId: 'nell', provenance: 'workflow-session', workflows: [run], ...quiet });
    const { entries } = railWork([row('nell', { workflows: [run] }), flow]).work.get('nell')!;
    expect(entries).toMatchObject([{ key: 'flow', state: 'running' }]);
    expect(entries[0]!.run).toBeUndefined();
  });

  it('marks the closed toggle when the open session is inside, and keeps a parent cycle listed', () => {
    expect(railWork([row('nell'), step('s', 'nell', { active: true })]).work.get('nell')!.active).toBe(true);
    expect(ids(railWork([step('a', 'b'), step('b', 'a')]).sessions)).toEqual(['a', 'b']);
  });
});
