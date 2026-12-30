import type { FileItem } from '@agimon-ai/po-web-components';
import { describe, expect, it } from 'vitest';

import {
  isArtifactRunOpen,
  readableName,
  workflowArtifactRuns,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowArtifactSource';
import type { Workflow } from '../../src/schemas/workflowEngine';
import { planWorkflowJobs } from '../../src/services/workflowRuns';
import type { WorkflowJobView, WorkflowRunView } from '../../src/types/webWorkflows';

const file = (path: string, modifiedAt = 1): FileItem => ({
  path,
  name: path.split('/').at(-1)!,
  size: 10,
  modifiedAt,
});
const job = (name: string, status: WorkflowJobView['status'], artifacts?: string[]): WorkflowJobView => ({
  name,
  phase: 'job',
  status,
  steps: [],
  ...(artifacts === undefined ? {} : { artifacts }),
});
const run = (runKey: string, overrides: Partial<WorkflowRunView> = {}): WorkflowRunView => ({
  runKey,
  workspace: 'default',
  displayName: runKey,
  workflowName: 'dev-feature',
  workflowPath: 'automations/workflows/dev-feature.workflow.yml',
  stage: 'running',
  startedAt: '2026-10-22T09:00:00.000Z',
  jobs: [],
  ...overrides,
});

describe('workflow artifact source', () => {
  it('puts live runs first, then newest, and keeps runs owned elsewhere out', () => {
    const at = (hour: number) => ({ startedAt: `2026-10-22T0${hour}:00:00.000Z` });
    const runs = workflowArtifactRuns(
      [
        run('finished', { ...at(8), stage: 'completed', outcome: 'success' }),
        run('empty', { stage: 'completed', outcome: 'success' }),
        run('active', at(1)),
        run('parked', { ...at(2), stage: 'error', waiting: true }),
        run('broken', { ...at(3), stage: 'error', failedJob: 'seo-check' }),
        run('halted', { ...at(4), stage: 'error', stoppedByUser: true }),
        run('elsewhere', { ownerSessionId: 'other' }),
      ],
      [file('workflows/default/finished/plan.md')],
      'session',
    );
    expect(runs.map((entry) => [entry.key, entry.state, entry.failedAt])).toEqual([
      ['default/parked', 'waiting', undefined],
      ['default/active', 'running', undefined],
      ['default/finished', 'done', undefined],
      ['default/halted', 'stopped', undefined],
      ['default/broken', 'failed', 'SEO check'],
    ]);
  });

  it('lists every written file once: results on top, logs and working files below, blanks nowhere', () => {
    const [ship] = workflowArtifactRuns(
      [
        run('ship', {
          jobs: [
            job('plan', 'completed', ['plan.md']),
            job('draft', 'running', ['DRAFT.md', 'parts/']),
            job('verify', 'pending', ['verification.md']),
            job('skip', 'skipped', ['skipped.md']),
          ],
        }),
      ],
      [
        file('workflows/default/ship/plan.md', 1),
        file('workflows/default/ship/DRAFT.md', 5),
        file('workflows/default/ship/parts/intro.md', 4),
        file('workflows/default/ship/SEO_REPORT.md', 3),
        file('workflows/default/ship/history/r001/DRAFT.md', 2),
        file('workflows/default/ship/steps.ndjson', 9),
        file('workflows/default/ship/engine.log', 8),
        { ...file('workflows/default/ship/verification.md'), size: 0 },
      ],
      'session',
    );
    expect(ship!.results.map((entry) => [entry.label, entry.activity])).toEqual([
      ['Draft', 'writing'],
      ['Intro', 'writing'],
      ['SEO report', undefined],
      ['Plan', undefined],
    ]);
    expect(ship!.other.map((entry) => entry.engine ?? entry.label)).toEqual(['log', 'steps', 'Draft (history/r001)']);
    expect(ship!.upcoming).toBe(1);
  });

  it('opens a failed run on its log and offers deeper files when nothing is at the top', () => {
    const runs = workflowArtifactRuns(
      [run('broken', { stage: 'error', jobs: [job('draft', 'failed', ['draft.md'])] })],
      [
        file('workflows/default/broken/engine.log'),
        { ...file('workflows/default/broken/draft.md'), size: 0 },
        file('workflows/default/old/one/notes.md', 7),
        file('workflows/default/old/two/notes.md', 6),
      ],
      'session',
    );
    expect(runs[0]).toMatchObject({ results: [], other: [{ engine: 'log' }], upcoming: 0 });
    // Two files of one name are told apart by their folder.
    expect(runs[1]).toMatchObject({ title: 'old', started: false, at: 7 });
    expect(runs[1]!.results.map((entry) => entry.label)).toEqual(['Notes (one)', 'Notes (two)']);
  });

  it('marks the parked job of a waiting run for review and keeps a run key apart per workspace', () => {
    const runs = workflowArtifactRuns(
      [run('fix', { stage: 'error', waiting: true, jobs: [job('review', 'paused', ['review.md'])] })],
      [file('workflows/default/fix/review.md'), file('workflows/repo/fix/review.md')],
      'session',
    );
    expect(runs.map((entry) => [entry.key, entry.results[0]!.activity])).toEqual([
      ['default/fix', 'review'],
      ['repo/fix', undefined],
    ]);
  });

  it('keeps only runs with a match while searching, and opens them', () => {
    const runs = workflowArtifactRuns(
      [run('active', { jobs: [job('plan', 'pending', ['plan.md'])] }), run('match')],
      [file('workflows/default/match/draft.md')],
      'session',
      'draft',
    );
    expect(runs.map((entry) => entry.key)).toEqual(['default/match']);
    expect(isArtifactRunOpen('default/match', 3, { 'default/match': false }, 'draft')).toBe(true);
    expect(isArtifactRunOpen('default/match', 0, undefined, '')).toBe(true);
    expect(isArtifactRunOpen('default/match', 1, undefined, '')).toBe(false);
    expect(isArtifactRunOpen('default/match', 0, { 'default/match': false }, '')).toBe(false);
  });

  it.each([
    ['SEO_REPORT.md', 'SEO report'],
    ['copy-review.md', 'Copy review'],
    ['RUN_SLUG', 'Run slug'],
    ['Q3 Plan.docx', 'Q3 Plan'],
    ['.env', '.env'],
  ])('reads %s as %s', (name, label) => expect(readableName(name)).toBe(label));

  it('plans each job with the files its steps declare', () => {
    const workflow = {
      jobs: {
        plan: { steps: [{ name: 'Plan', artifacts: ['plan.md'] }] },
        build: { steps: [{ name: 'Build' }] },
      },
    } as unknown as Workflow;
    expect(planWorkflowJobs(workflow, ['plan', 'build']).map((entry) => entry.artifacts)).toEqual([
      ['plan.md'],
      undefined,
    ]);
  });
});
