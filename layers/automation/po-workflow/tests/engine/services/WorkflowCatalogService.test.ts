import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { Workflow } from '../../../src/schemas/workflowEngine';
import { workflowRoleRequirements } from '../../../src/services/jobIdentity';
import {
  compatibleRunners,
  describeWorkflowDispatch,
  readWorkflowCatalog,
  summarizeWorkflow,
} from '../../../src/services/WorkflowCatalogService';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function repository(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-catalog-'));
  directories.push(directory);
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(directory, name), contents);
  return directory;
}

const BLOG_WORKFLOW = `name: Blog Writing
description: Research, outline, and draft a post.
tags:
  - writing
on:
  workflow_dispatch:
    inputs:
      brief:
        description: What the post is about.
        required: true
      tone:
        default: practical
        options: [practical, playful]
  user_prompt: {}
run-directory:
  description: Drafts and evidence.
  entries:
    - path: research.md
      kind: file
      description: Verified facts and gaps.
      produced-by: [research]
jobs:
  research:
    runs-on: macos-latest
    steps:
      - name: Research the brief
        interactiveRun:
          tmux: po --auto-stop "$JOB_SYSTEM_PROMPT"
          cmux: po --auto-stop "$JOB_SYSTEM_PROMPT"
  draft:
    steps:
      - run:
          tmux: echo draft
`;

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('readWorkflowCatalog', () => {
  it('lists every workflow file under the directory with its own metadata', async () => {
    const directory = repository({
      'blog.workflow.yml': BLOG_WORKFLOW,
      'notes.md': '# not a workflow',
    });
    const entries = await readWorkflowCatalog(directory, runtime);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      relativePath: 'blog.workflow.yml',
      name: 'Blog Writing',
      description: 'Research, outline, and draft a post.',
      tags: ['writing'],
    });
    expect(entries[0]?.path.endsWith('/blog.workflow.yml')).toBe(true);
  });

  it('answers with an empty catalog for a directory holding no workflows', async () => {
    expect(await readWorkflowCatalog(repository({ 'readme.md': 'hello' }), runtime)).toEqual([]);
  });
});

describe('summarizeWorkflow', () => {
  it('reads the triggers, inputs, jobs, artifacts and runners a launch form needs', async () => {
    const directory = repository({ 'blog.workflow.yml': BLOG_WORKFLOW });
    const detail = await summarizeWorkflow(join(directory, 'blog.workflow.yml'), (path) =>
      new WorkflowParserService(runtime).parseWorkflowFile(path),
    );
    expect(detail.error).toBeUndefined();
    expect(detail.triggers).toEqual(['workflow_dispatch', 'user_prompt']);
    expect(detail.inputs).toEqual([
      { name: 'brief', description: 'What the post is about.', required: true },
      { name: 'tone', default: 'practical', options: ['practical', 'playful'] },
    ]);
    expect(detail.jobs).toEqual([
      { name: 'research', runsOn: 'macos-latest', steps: ['Research the brief'] },
      { name: 'draft', steps: ['step 1'] },
    ]);
    expect(detail.artifacts).toEqual([
      { path: 'research.md', kind: 'file', description: 'Verified facts and gaps.', producedBy: ['research'] },
    ]);
    expect(detail.runners).toEqual(['tmux']);
  });

  it('reports child definitions separately without constraining root runners', async () => {
    const definition = {
      jobs: { draft: { steps: [{ customRun: { prompt: 'draft' } }] } },
      'child-jobs': {
        review: {
          inputs: { run: { type: 'string', default: 'not-a-runner' } },
          steps: [{ name: 'Review', interactiveRun: { tmux: 'po', cmux: 'po' } }],
        },
      },
    } as unknown as Workflow;
    const detail = await summarizeWorkflow('/workflow.yml', () => definition);
    expect(detail.jobs).toEqual([{ name: 'draft', steps: ['step 1'] }]);
    expect(detail.childJobs).toEqual([{ name: 'review', steps: ['Review'] }]);
    expect(detail.runners).toBeUndefined();
  });

  it('reports effective imported/extended roles, allowed child groups and repair roles together', async () => {
    const directory = repository({
      'base.yml': JSON.stringify({
        jobs: {
          '.template': {
            identity: { roles: ['writer'] },
            children: ['production'],
            'acceptance-criteria': { delivered: { description: 'Complete', 'verified-by': 'production' } },
            steps: [],
          },
        },
        'child-jobs': {
          production: { identity: { roles: ['writer', 'narrator'] }, steps: [{ customRun: { prompt: 'produce' } }] },
          unused: { identity: { roles: ['publisher'] }, steps: [] },
        },
        repair: { identity: { roles: ['reviewer'] }, steps: [] },
      }),
      'main.yml': JSON.stringify({
        imports: ['./base.yml'],
        jobs: { draft: { extends: '.template', steps: [{ customRun: { prompt: 'draft' } }] } },
      }),
    });
    const detail = await summarizeWorkflow(join(directory, 'main.yml'), (path) =>
      new WorkflowParserService(runtime).parseWorkflowFile(path),
    );
    expect(detail.error).toBeUndefined();
    expect(detail.jobs).toEqual([{ name: 'draft', steps: ['step 1'], identity: { roles: ['writer'] } }]);
    expect(detail.childJobs).toEqual([
      { name: 'production', steps: ['step 1'], identity: { roles: ['writer', 'narrator'] } },
      { name: 'unused', steps: [], identity: { roles: ['publisher'] } },
    ]);
    expect(detail.repair).toEqual({ name: 'repair-triage', steps: [], identity: { roles: ['reviewer'] } });
    expect(detail.identity).toEqual({
      roles: ['narrator', 'reviewer', 'writer'],
      groups: [
        { kind: 'job', job: 'draft', roles: ['writer'] },
        { kind: 'child', job: 'production', roles: ['writer', 'narrator'] },
        { kind: 'repair', job: 'repair-triage', roles: ['reviewer'] },
      ],
    });
  });

  it('walks shared and nested allowed children once and detaches every role list', async () => {
    const definition = {
      jobs: { a: { children: ['review'], steps: [] }, b: { children: ['review'], steps: [] } },
      'child-jobs': {
        review: { identity: { roles: ['reviewer'] }, children: ['narrate'], steps: [] },
        narrate: { identity: { roles: ['writer', 'narrator'] }, children: ['review'], steps: [] },
        unused: { identity: { roles: ['publisher'] }, steps: [] },
      },
      repair: { children: ['review'], steps: [] },
    } as unknown as Workflow;
    const result = workflowRoleRequirements(definition);
    expect(result).toEqual({
      roles: ['narrator', 'reviewer', 'writer'],
      groups: [
        { kind: 'child', job: 'review', roles: ['reviewer'] },
        { kind: 'child', job: 'narrate', roles: ['writer', 'narrator'] },
      ],
    });
    result.groups[0]!.roles.push('changed');
    expect(definition['child-jobs']!.review!.identity!.roles).toEqual(['reviewer']);
    const detail = await summarizeWorkflow('/workflow.yml', () => definition);
    detail.childJobs![0]!.identity!.roles.push('changed');
    expect(definition['child-jobs']!.review!.identity!.roles).toEqual(['reviewer']);
  });

  it('keeps role-less summaries compatible and refuses missing allowed child definitions', async () => {
    const roleless = { jobs: { build: { steps: [] } } } as unknown as Workflow;
    expect(workflowRoleRequirements(roleless)).toEqual({ roles: [], groups: [] });
    expect(await summarizeWorkflow('/workflow.yml', () => roleless)).not.toHaveProperty('identity');
    const missing = { jobs: { lead: { children: ['missing'], steps: [] } } } as unknown as Workflow;
    expect(() => workflowRoleRequirements(missing)).toThrow('missing');
    expect((await summarizeWorkflow('/workflow.yml', () => missing)).error).toContain('missing');
  });

  // One unparseable file in a repository must not take the whole board down.
  it('reports a parse failure as an error rather than throwing', async () => {
    const directory = repository({ 'broken.workflow.yml': 'name: [unclosed\n' });
    const detail = await summarizeWorkflow(join(directory, 'broken.workflow.yml'), (path) =>
      new WorkflowParserService(runtime).parseWorkflowFile(path),
    );
    expect(detail.error).toBeTruthy();
    expect(detail.jobs).toEqual([]);
  });
});

describe('compatibleRunners', () => {
  // Undefined and an empty array mean different things: undefined is a workflow
  // whose steps take any runner, an empty array is one whose steps agree on none.
  it('answers undefined when no step names a runner map', () => {
    const workflow = { jobs: { build: { steps: [{ run: 'echo hi' }] } } } as unknown as Workflow;
    expect(compatibleRunners(workflow)).toBeUndefined();
  });

  it('keeps only the runners every step agrees on', () => {
    const workflow = {
      jobs: {
        build: { steps: [{ run: { tmux: 'a', cmux: 'a' } }] },
        test: { steps: [{ interactiveRun: { tmux: 'b' } }] },
      },
    } as unknown as Workflow;
    expect(compatibleRunners(workflow)).toEqual(['tmux']);
  });
});

describe('compatibleRunners with named custom runners', () => {
  const runners = { runA: { runConfig: { thinking: 'low' } }, runB: { runConfig: { thinking: 'high' } } };

  it('offers declared runners beside the command maps customRun steps name', () => {
    const workflow = {
      runners,
      jobs: {
        plan: { steps: [{ customRun: { prompt: 'plan' }, interactiveRun: { terminal: 'po' } }] },
        check: { steps: [{ run: 'echo hi' }] },
      },
    } as unknown as Workflow;
    expect(compatibleRunners(workflow)).toEqual(['runA', 'runB', 'terminal']);
  });

  it('drops a custom runner a command-only step cannot run on', () => {
    const workflow = {
      runners,
      jobs: {
        plan: { steps: [{ customRun: { prompt: 'plan' }, interactiveRun: { terminal: 'po' } }] },
        ship: { steps: [{ run: { terminal: 'ship' } }] },
      },
    } as unknown as Workflow;
    expect(compatibleRunners(workflow)).toEqual(['terminal']);
  });

  it('offers the runners a customRun map names beside its command maps', () => {
    const workflow = {
      jobs: {
        develop: {
          steps: [
            {
              customRun: { 'pi-codex': { prompt: 'go' }, 'pi-claude': { prompt: 'go' } },
              interactiveRun: { default: 'pi', codex: 'pi', claude: 'claude' },
            },
          ],
        },
        check: { steps: [{ run: 'echo hi' }] },
      },
    } as unknown as Workflow;
    expect(compatibleRunners(workflow)).toEqual(['claude', 'codex', 'default', 'pi-claude', 'pi-codex']);
  });

  it('does not read a runner named run as a command map', () => {
    const workflow = {
      runners: { run: { runConfig: { thinking: 'low' } } },
      jobs: { plan: { steps: [{ customRun: { prompt: 'plan' } }] } },
    } as unknown as Workflow;
    expect(compatibleRunners(workflow)).toEqual(['run']);
  });
});

describe('describeWorkflowDispatch', () => {
  it('answers with no inputs for a workflow that declares no dispatch trigger', () => {
    expect(describeWorkflowDispatch({ on: { user_prompt: {} } } as unknown as Workflow)).toEqual([]);
  });

  // A field that does not match the declared shape is skipped rather than
  // failing the read: a form showing most fields beats one showing none.
  it('keeps the fields it understands and drops the rest', () => {
    const workflow = {
      on: { workflow_dispatch: { inputs: { branch: { default: 'main', type: 'string', nonsense: 3 } } } },
    } as unknown as Workflow;
    expect(describeWorkflowDispatch(workflow)).toEqual([{ name: 'branch', default: 'main', type: 'string' }]);
  });
});
