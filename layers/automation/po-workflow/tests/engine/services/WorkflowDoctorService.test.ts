import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileError } from '@agimon-ai/po-core/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { diagnoseWorkflow, diagnoseWorkflows } from '../../../src/services/WorkflowDoctorService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const HOST_KEYS = ['preset', 'modes', 'profile', 'domains', 'model', 'thinking'];
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function repository(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-doctor-'));
  directories.push(directory);
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(directory, name), contents);
  return directory;
}

const TEMPLATED = `name: Templated
commands:
  pi:
    inProcess: true
    run: pi {% if preset %}--preset {{ preset | shell }}{% endif %} {{ prompt | shell }}
  claude:
    run: claude {% if skipPermissions %}--dangerously-skip-permissions{% endif %} {{ prompt | shell }}
jobs:
  build:
    steps:
      - name: Build
        prompt: Build it
        runConfig:
          preset: dev
          skipPermissions: "true"
          prest: dev
        interactiveRun:
          - command: pi
          - command: claude
            runConfig:
              effort: high
`;

const CUSTOM = `name: Custom
runners:
  fast:
    runConfig:
      model: openai-codex/gpt-6-luna
      speed: max
jobs:
  build:
    steps:
      - name: Build
        runConfig:
          preset: dev
          profil: work
        customRun:
          prompt: Build it
      - name: Keyed
        run: echo fallback
        customRun:
          fast:
            prompt: Build it fast
            runConfig:
              thinkin: low
`;

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('diagnoseWorkflow', () => {
  it("fails a runConfig key no offered command reads and the host does not know, as the host's run would", async () => {
    const path = join(repository({ 'templated.workflow.yml': TEMPLATED }), 'templated.workflow.yml');

    const { diagnostics } = await diagnoseWorkflow(path, { runtime, runConfigKeys: HOST_KEYS });

    // skipPermissions is claude's, which the step also offers; effort is read by no claude template.
    expect(diagnostics).toEqual([
      {
        level: 'error',
        code: 'unknown-run-config-key',
        location: 'jobs.build › Build',
        message: 'runConfig key "prest" is neither a host setting nor read by the "pi" or "claude" command.',
      },
      {
        level: 'warning',
        code: 'WORKFLOW_INACTIVE_CONFIG',
        location: 'jobs.build › Build',
        message: 'runConfig key "effort" is neither a host setting nor read by the "claude" command.',
      },
    ]);
  });

  it("only warns about templated keys when it does not know the host's keys", async () => {
    const path = join(repository({ 'templated.workflow.yml': TEMPLATED }), 'templated.workflow.yml');

    const { diagnostics } = await diagnoseWorkflow(path, { runtime });

    expect(diagnostics.every((diagnostic) => diagnostic.level === 'warning')).toBe(true);
    expect(diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      expect.stringContaining('"prest" is not read by the "pi" or "claude" command; a host may still read it'),
      expect.stringContaining('"effort" is not read by the "claude" command'),
    ]);
  });

  it('reports declared checkout isolation and omits it when undeclared', async () => {
    const source = 'jobs:\n  build:\n    steps: [{ run: echo ok }]\n';
    const directory = repository({ 'isolated.yml': `isolation: checkout\n${source}`, 'shared.yml': source });

    expect(await diagnoseWorkflow(join(directory, 'isolated.yml'), { runtime })).toMatchObject({
      diagnostics: [],
      isolation: 'checkout',
    });
    expect(await diagnoseWorkflow(join(directory, 'shared.yml'), { runtime })).not.toHaveProperty('isolation');
  });
  it('checks customRun steps and custom runners against the host keys, and flags customRun with no fallback', async () => {
    const path = join(repository({ 'custom.workflow.yml': CUSTOM }), 'custom.workflow.yml');

    const { diagnostics } = await diagnoseWorkflow(path, { runtime, runConfigKeys: HOST_KEYS });

    expect(diagnostics).toEqual([
      expect.objectContaining({
        level: 'error',
        location: 'jobs.build › Build',
        message: 'runConfig key "profil" is not a host setting.',
      }),
      expect.objectContaining({ level: 'warning', code: 'custom-run-only', location: 'jobs.build › Build' }),
      expect.objectContaining({
        level: 'warning',
        code: 'WORKFLOW_INACTIVE_CONFIG',
        location: 'jobs.build › Keyed › customRun.fast',
        message: 'runConfig key "thinkin" is not a host setting.',
      }),
      expect.objectContaining({
        level: 'warning',
        code: 'WORKFLOW_INACTIVE_CONFIG',
        location: 'runners.fast',
        message: expect.stringContaining('"speed"'),
      }),
    ]);
    const selected = await diagnoseWorkflow(path, { runtime, runConfigKeys: HOST_KEYS, selection: { runner: 'fast' } });
    expect(selected.diagnostics.filter((d) => d.level === 'error').map((d) => d.location)).toEqual([
      'jobs.build › Build',
      'jobs.build › Keyed › customRun.fast',
      'runners.fast',
    ]);
    // Without the host's keys nothing says what a customRun step may carry.
    expect((await diagnoseWorkflow(path, { runtime })).diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      'custom-run-only',
    ]);
  });

  it('checks child steps and child input scope, and warns when child work exceeds the lead timeout', async () => {
    const path = join(
      repository({
        'children.workflow.yml': `jobs:
  draft:
    children: [review]
    acceptance-criteria:
      accuracy: { description: Verified claims, verified-by: review }
    completion: { max-continuations: 3 }
    steps:
      - timeout-minutes: 5
        customRun: { prompt: draft }
child-jobs:
  review:
    inputs:
      focus: { type: string, required: true }
    runConfig: { prest: help }
    steps:
      - run: echo \${{ inputs.focus }}
      - timeout-minutes: 10
        customRun: { prompt: 'Review \${{ inputs.focus }} and \${{ inputs.secret }}' }
`,
      }),
      'children.workflow.yml',
    );
    const { diagnostics } = await diagnoseWorkflow(path, { runtime, runConfigKeys: HOST_KEYS });
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unsafe-child-input', location: 'child-jobs.review › step 1' }),
        expect.objectContaining({
          code: 'WORKFLOW_INACTIVE_CONFIG',
          level: 'warning',
          location: 'child-jobs.review › step 2',
          message: expect.stringContaining('prest'),
        }),
        expect.objectContaining({ code: 'child-exceeds-lead-timeout', level: 'warning', location: 'jobs.draft' }),
        expect.objectContaining({
          code: 'undeclared-child-input',
          level: 'error',
          message: expect.stringContaining('secret'),
        }),
      ]),
    );
    expect(diagnostics.some((item) => item.code === 'undeclared-input' && item.message.includes('focus'))).toBe(false);
  });

  it('reports each parser problem, unknown needs, runners no step agrees on, and undeclared inputs', async () => {
    const root = repository({
      'broken.workflow.yml': `name: Broken
jobs:
  build:
    steps:
      - name: Build
        prompt: go
        interactiveRun:
          - command: missing
        choice: nowhere
`,
      'loose.workflow.yml': `name: Loose
on:
  workflow_dispatch:
    inputs:
      brief: {}
jobs:
  build:
    steps:
      - run:
          codex: echo \${{ inputs.brief }}
  ship:
    needs: [build, deploy]
    steps:
      - run:
          claude: echo \${{ inputs.target }}
`,
    });

    const broken = (await diagnoseWorkflow(join(root, 'broken.workflow.yml'), { runtime })).diagnostics;
    const loose = (await diagnoseWorkflow(join(root, 'loose.workflow.yml'), { runtime })).diagnostics;

    expect(broken).toHaveLength(1);
    expect(broken.every((diagnostic) => diagnostic.level === 'error' && diagnostic.code === 'invalid-workflow')).toBe(
      true,
    );
    expect(broken.map((diagnostic) => diagnostic.message)).toEqual(
      expect.arrayContaining([expect.stringContaining('"missing"')]),
    );
    expect(loose).toEqual([
      expect.objectContaining({ level: 'error', code: 'unknown-job', location: 'jobs.ship' }),
      expect.objectContaining({ level: 'warning', code: 'no-common-runner' }),
      expect.objectContaining({
        level: 'warning',
        code: 'undeclared-input',
        message: expect.stringContaining('target'),
      }),
    ]);
  });
});

describe('diagnoseWorkflows', () => {
  it('reports inaccessible paths and continues with the next workflow', async () => {
    const root = repository({ 'good.workflow.yml': 'name: Good\njobs:\n  build:\n    steps:\n      - run: echo ok\n' });
    const info = vi.spyOn(runtime.fs, 'fileInfo').mockResolvedValueOnce({
      ok: false,
      error: new FileError({ code: 'permission_denied', message: 'private details' }),
    });
    try {
      const reports = await diagnoseWorkflows([join(root, 'blocked'), join(root, 'good.workflow.yml')], { runtime });
      expect(reports[0]?.diagnostics).toEqual([
        {
          level: 'error',
          code: 'workflow-path-unreadable',
          message: 'Cannot inspect workflow path: permission_denied.',
        },
      ]);
      expect(reports[1]?.name).toBe('Good');
    } finally {
      info.mockRestore();
    }
  });

  it('checks every workflow file under a directory, one that does not parse included', async () => {
    const root = repository({
      'good.workflow.yml': 'name: Good\njobs:\n  build:\n    steps:\n      - run: echo ok\n',
      'bad.workflow.yml': 'name: [unclosed\n',
      'notes.yml': 'not a workflow',
    });

    const reports = await diagnoseWorkflows([root], { runtime });

    expect(reports.map((report) => [report.path.split('/').at(-1), report.diagnostics.length > 0])).toEqual([
      ['bad.workflow.yml', true],
      ['good.workflow.yml', false],
    ]);
  });
});
