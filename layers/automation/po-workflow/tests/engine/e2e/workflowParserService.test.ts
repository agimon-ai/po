import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
/**
 * E2E tests for WorkflowParserService
 *
 * Tests parsing, interpolation, job ordering, and matrix expansion
 * against real workflow YAML fixtures.
 */
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

import { Schema as S } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AcceptanceCriterionSchema, ChildJobInputSchema, JobSchema } from '../../../src/schemas/workflowEngine';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const TEST_FILE_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(TEST_FILE_DIR, '../fixtures');
const NONEXISTENT_WORKFLOW = '/nonexistent/workflow.yml';
const NONEXISTENT_SECRETS = '/nonexistent/secrets.env';
const SECRETS_FILENAME = 'secrets.env';
const SECRETS_TMP_PREFIX = join(tmpdir(), 'parser-secrets-');
const SECRETS_CONTENT = 'DB_HOST=localhost\nDB_PORT=5432\n# comment line\n\nAPI_KEY=abc123';
const SECRETS_EXPECTED_COUNT = 3;
const SECRETS_DB_HOST_KEY = 'DB_HOST';
const SECRETS_DB_HOST_VALUE = 'localhost';
const SECRETS_DB_PORT_KEY = 'DB_PORT';
const SECRETS_DB_PORT_VALUE = '5432';
const SECRETS_API_KEY_KEY = 'API_KEY';
const SECRETS_API_KEY_VALUE = 'abc123';
const MALFORMED_SECRETS_CONTENT = 'VALID=yes\nno-equals-here\n\nALSO_VALID=ok';
const MALFORMED_SECRETS_EXPECTED_COUNT = 2;
const MALFORMED_VALID_KEY = 'VALID';
const MALFORMED_VALID_VALUE = 'yes';
const MALFORMED_ALSO_VALID_KEY = 'ALSO_VALID';
const MALFORMED_ALSO_VALID_VALUE = 'ok';

const runtime = createTestWorkflowRuntime({
  cwd: tmpdir(),
  homeDirectory: tmpdir(),
  temporaryDirectory: tmpdir(),
  baseEnvironment: {},
});

describe('WorkflowParserService E2E', () => {
  const parser = new WorkflowParserService(runtime);

  describe('stored workflows', () => {
    let library: string;
    beforeEach(() => {
      library = mkdtempSync(join(tmpdir(), 'parser-library-'));
    });
    afterEach(() => rmSync(library, { recursive: true, force: true }));
    /** A workflow in a library folder, parsed by a runtime that knows the folder as a source. */
    const parseStored = (body: string) => {
      const path = join(library, 'stored.workflow.yaml');
      writeFileSync(path, `name: Stored\n${body}jobs:\n  only:\n    steps:\n      - run: echo ok\n`);
      return new WorkflowParserService({
        ...runtime,
        library: [{ source: 'org', directory: library }],
      }).parseWorkflowFile(path);
    };

    it('refuses imports and relative tools or instructions, which have no folder to resolve against', async () => {
      await expect(parseStored('imports:\n  - ./base.workflow.yaml\n')).rejects.toThrow(/cannot use imports/);
      await expect(parseStored('tools: ./tools\n')).rejects.toThrow(/relative path/);
      await expect(parseStored('instructions: ./SKILL.md\n')).rejects.toThrow(/relative path/);
    });

    it('accepts absolute tools paths and plain workflows', async () => {
      expect((await parseStored('tools: /workspace/tools\n')).tools).toBe('/workspace/tools');
      expect((await parseStored('')).name).toBe('Stored');
    });

    it('leaves repository workflows free to import relative files', async () => {
      writeFileSync(join(library, 'base.workflow.yaml'), 'env:\n  FROM_BASE: yes\n');
      const path = join(library, 'repo.workflow.yaml');
      writeFileSync(
        path,
        'name: Repo\nimports:\n  - ./base.workflow.yaml\njobs:\n  only:\n    steps:\n      - run: echo ok\n',
      );
      expect((await parser.parseWorkflowFile(path)).env?.FROM_BASE).toBe('yes');
    });
  });
  describe('parseWorkflowFile', () => {
    it('should parse a simple workflow YAML', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));

      expect(workflow.name).toBe('Test Workflow');
      expect(workflow.tags).toEqual(['test', 'example']);
      expect(workflow.env?.TEST_VAR).toBe('hello-world');
      expect(workflow.jobs['echo-job']).toBeDefined();
      expect(workflow.jobs['dependent-job']).toBeDefined();
    });

    it('should parse workflow_dispatch inputs with defaults', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));

      const inputs = workflow.on?.workflow_dispatch?.inputs;
      expect(inputs?.greeting).toBeDefined();
      expect(inputs?.greeting?.default).toBe('Hi there');
      expect(inputs?.greeting?.description).toBe('A greeting message');
    });

    it('should parse matrix strategy', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'matrix-workflow.yml'));

      const job = workflow.jobs['matrix-job'];
      expect(job.strategy?.matrix?.include).toHaveLength(2);
      expect(job.strategy?.matrix?.include?.[0]).toEqual({ target: 'api', port: '3000' });
      expect(job.strategy?.matrix?.include?.[1]).toEqual({ target: 'app', port: '4000' });
    });

    it('rejects a removed worktree block with the migration path', async () => {
      await expect(parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'removed-worktree-block.yml'))).rejects.toThrow(
        '`worktree:` was removed. Declare `isolation: checkout`',
      );
    });

    it('rejects a removed worktree block during template inspection', async () => {
      await expect(
        parser.parseWorkflowTemplateFile(resolve(FIXTURES_DIR, 'removed-worktree-block.yml')),
      ).rejects.toThrow('`worktree:` was removed');
    });

    it('rejects a removed launch-command with the migration path', async () => {
      await expect(parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'launch-command-workflow.yml'))).rejects.toThrow(
        'launch-command was removed',
      );
    });
    it('parses a declared checkout isolation and rejects any other value', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'workflow-isolation-'));
      const jobs = 'jobs:\n  work:\n    steps:\n      - run: echo work\n';
      writeFileSync(join(tmpDir, 'checkout.yml'), `isolation: checkout\n${jobs}`);
      writeFileSync(join(tmpDir, 'other.yml'), `isolation: container\n${jobs}`);

      try {
        expect((await parser.parseWorkflowFile(join(tmpDir, 'checkout.yml'))).isolation).toBe('checkout');
        expect((await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'))).isolation).toBeUndefined();
        await expect(parser.parseWorkflowFile(join(tmpDir, 'other.yml'))).rejects.toThrow();
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should parse user_prompt trigger', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));

      expect(workflow.on).toBeDefined();
      expect('user_prompt' in workflow.on!).toBe(true);
      expect(workflow.env?.CONTEXT_FILE).toBe('.workflow/context.md');
    });

    it('should parse optional workspace metadata', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'user-prompt-workflow.yml'));

      expect(workflow.workspace).toBe('agiflow');
    });

    it('should throw for nonexistent workflow file', async () => {
      await expect(parser.parseWorkflowFile(NONEXISTENT_WORKFLOW)).rejects.toThrow('not found');
    });
  });

  describe('resolveJobOrder', () => {
    it('should resolve all jobs in correct dependency order', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));
      const order = parser.resolveJobOrder(workflow.jobs, null);

      expect(order).toContain('echo-job');
      expect(order).toContain('dependent-job');
      expect(order.indexOf('echo-job')).toBeLessThan(order.indexOf('dependent-job'));
    });

    it('should resolve a single job with its dependencies', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));
      const order = parser.resolveJobOrder(workflow.jobs, 'dependent-job');

      expect(order).toEqual(['echo-job', 'dependent-job']);
    });

    it('should resolve a single job without dependencies', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));
      const order = parser.resolveJobOrder(workflow.jobs, 'echo-job');

      expect(order).toEqual(['echo-job']);
    });

    it('should throw for unknown job', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));

      expect(() => parser.resolveJobOrder(workflow.jobs, 'nonexistent')).toThrow('Job not found');
    });
  });

  describe('expandMatrix', () => {
    it('should expand matrix include entries', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'matrix-workflow.yml'));
      const combos = parser.expandMatrix(workflow.jobs['matrix-job']);

      expect(combos).toHaveLength(2);
      expect(combos[0]).toEqual({ target: 'api', port: '3000' });
      expect(combos[1]).toEqual({ target: 'app', port: '4000' });
    });

    it('should return single empty entry for jobs without matrix', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'test-workflow.yml'));
      const combos = parser.expandMatrix(workflow.jobs['echo-job']);

      expect(combos).toEqual([{}]);
    });
  });

  describe('interpolate', () => {
    it('should interpolate input values', () => {
      const result = parser.interpolate('Hello ${{ inputs.greeting }}', {
        inputs: new Map([['greeting', 'World']]),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('Hello World');
    });

    it('should interpolate matrix values', () => {
      const result = parser.interpolate('Build ${{ matrix.target }} on ${{ matrix.port }}', {
        inputs: new Map(),
        matrix: { target: 'api', port: '3000' },
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('Build api on 3000');
    });

    it('should interpolate env values', () => {
      const result = parser.interpolate('Var is ${{ env.MY_VAR }}', {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: { MY_VAR: 'test-value' },
      });

      expect(result).toBe('Var is test-value');
    });

    it('should interpolate secrets', () => {
      const result = parser.interpolate('Token: ${{ secrets.MY_TOKEN }}', {
        inputs: new Map(),
        matrix: {},
        secrets: new Map([['MY_TOKEN', 'secret123']]),
        env: {},
      });

      expect(result).toBe('Token: secret123');
    });

    it('should handle multiple interpolations in one string', () => {
      const result = parser.interpolate('${{ inputs.a }} and ${{ inputs.b }}', {
        inputs: new Map([
          ['a', 'first'],
          ['b', 'second'],
        ]),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('first and second');
    });

    it('should return empty string for missing values', () => {
      const result = parser.interpolate('${{ inputs.missing }}', {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('');
    });

    it('should resolve runner.os to macOS', () => {
      const result = parser.interpolate('${{ runner.os }}', {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('macOS');
    });

    it('should resolve github.sha to a git commit hash or local', () => {
      const result = parser.interpolate('${{ github.sha }}', {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toMatch(/^[a-f0-9]{40}$|^local$/);
    });

    it('should resolve hashFiles expressions to local', () => {
      const result = parser.interpolate("${{ hashFiles('**/*.lock') }}", {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('local');
    });

    it('should preserve unrecognized expressions', () => {
      const result = parser.interpolate('${{ unknown.expression }}', {
        inputs: new Map(),
        matrix: {},
        secrets: new Map(),
        env: {},
      });

      expect(result).toBe('${{ unknown.expression }}');
    });
  });

  describe('isActionSkipped', () => {
    it('should skip standard GitHub actions', () => {
      expect(parser.isActionSkipped('actions/checkout@v4')).toBe(true);
      expect(parser.isActionSkipped('actions/setup-node@v4')).toBe(true);
      expect(parser.isActionSkipped('actions/cache@v3')).toBe(true);
      expect(parser.isActionSkipped('pnpm/action-setup@v2')).toBe(true);
    });

    it('should not skip custom actions', () => {
      expect(parser.isActionSkipped('custom/my-action@v1')).toBe(false);
    });
  });

  describe('generateHumanReadableId', () => {
    it('should generate an id in adjective-noun format', () => {
      const id = parser.generateHumanReadableId();

      expect(id).toMatch(/^[a-z]+-[a-z]+$/);
    });

    it('should generate different ids', () => {
      const ids = new Set(Array.from({ length: 20 }, () => parser.generateHumanReadableId()));

      expect(ids.size).toBeGreaterThan(1);
    });
  });

  describe('workflow tools', () => {
    let directory: string;
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'workflow-tools-parser-'));
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    it('retains declaring YAML origins for imported defaults, jobs, templates and repair', async () => {
      const base = join(directory, 'base');
      mkdirSync(base);
      writeFileSync(
        join(base, 'nested.yml'),
        JSON.stringify({ tools: './common', jobs: { '.shared': { tools: './shared', steps: [] } } }),
      );
      writeFileSync(
        join(base, 'base.yml'),
        JSON.stringify({
          imports: ['./nested.yml'],
          repair: { tools: './repair', steps: [] },
          jobs: { imported: { tools: './imported', steps: [] } },
        }),
      );
      const path = join(directory, 'main.yml');
      writeFileSync(
        path,
        JSON.stringify({
          imports: ['./base/base.yml'],
          jobs: {
            inherited: { extends: '.shared', steps: [] },
            explicit: { extends: '.shared', tools: './own', steps: [] },
            defaulted: { steps: [] },
          },
        }),
      );

      const workflow = await parser.parseWorkflowFile(path);
      expect(workflow.tools).toBe(join(base, 'common'));
      expect(workflow.jobs.imported.tools).toBe(join(base, 'imported'));
      expect(workflow.jobs.inherited.tools).toBe(join(base, 'shared'));
      expect(workflow.jobs.explicit.tools).toBe(join(directory, 'own'));
      expect(workflow.jobs.defaulted.tools).toBeUndefined();
      expect(workflow.repair?.tools).toBe(join(base, 'repair'));
      const template = await parser.parseWorkflowTemplateFile(path);
      expect(template.tools).toBe(join(base, 'common'));
      expect((template.jobs as typeof workflow.jobs)['.shared'].tools).toBe(join(base, 'shared'));
    });

    it('keeps explicit workflow and job selections over imported defaults and templates', async () => {
      writeFileSync(
        join(directory, 'base.yml'),
        JSON.stringify({ tools: './base', jobs: { '.shared': { tools: './template', steps: [] } } }),
      );
      const path = join(directory, 'main.yml');
      writeFileSync(
        path,
        JSON.stringify({
          imports: ['./base.yml'],
          tools: './main',
          jobs: { work: { tools: './job', extends: '.shared', steps: [] } },
        }),
      );
      const workflow = await parser.parseWorkflowFile(path);
      expect(workflow.tools).toBe(join(directory, 'main'));
      expect(workflow.jobs.work.tools).toBe(join(directory, 'job'));
    });

    it('resolves the same definition independently when reparsed from a worktree', async () => {
      const worktree = join(directory, 'worktree');
      mkdirSync(worktree);
      const content = JSON.stringify({ tools: './tools', jobs: { work: { tools: './job-tools', steps: [] } } });
      writeFileSync(join(directory, 'workflow.yml'), content);
      writeFileSync(join(worktree, 'workflow.yml'), content);
      const original = await parser.parseWorkflowFile(join(directory, 'workflow.yml'));
      const reloaded = await parser.parseWorkflowFile(join(worktree, 'workflow.yml'));
      expect(original.tools).toBe(join(directory, 'tools'));
      expect(reloaded.tools).toBe(join(worktree, 'tools'));
      expect(reloaded.jobs.work.tools).toBe(join(worktree, 'job-tools'));
    });

    it.each(['', '   ', 'https://example.com/tools', 'file:///tools', './tools\n', './tools\u007f', 42])(
      'rejects invalid tools selections in concrete and partial definitions: %j',
      async (tools) => {
        const path = join(directory, 'invalid.yml');
        for (const declaration of [
          { tools, jobs: { work: { steps: [] } } },
          { jobs: { work: { tools, steps: [] } } },
          { repair: { tools, steps: [] }, jobs: { work: { steps: [] } } },
        ]) {
          writeFileSync(path, JSON.stringify(declaration));
          await expect(parser.parseWorkflowFile(path)).rejects.toThrow();
          await expect(parser.parseWorkflowTemplateFile(path)).rejects.toThrow();
        }
      },
    );

    it('resolves instructions from the declaring YAML and lets the workflow override an import', async () => {
      const base = join(directory, 'base');
      mkdirSync(base);
      writeFileSync(join(base, 'base.yml'), JSON.stringify({ instructions: './AGENTS.md', jobs: {} }));
      const inherited = join(directory, 'inherited.yml');
      writeFileSync(inherited, JSON.stringify({ imports: ['./base/base.yml'], jobs: { work: { steps: [] } } }));
      const explicit = join(directory, 'explicit.yml');
      writeFileSync(
        explicit,
        JSON.stringify({ imports: ['./base/base.yml'], instructions: './own.md', jobs: { work: { steps: [] } } }),
      );
      expect((await parser.parseWorkflowFile(inherited)).instructions).toBe(join(base, 'AGENTS.md'));
      expect((await parser.parseWorkflowFile(explicit)).instructions).toBe(join(directory, 'own.md'));
      writeFileSync(explicit, JSON.stringify({ instructions: 'https://example.com/a.md', jobs: {} }));
      await expect(parser.parseWorkflowFile(explicit)).rejects.toThrow();
    });
  });

  describe('resolveExtends', () => {
    it('should merge template steps before job steps', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const buildJob = workflow.jobs['build'];

      expect(buildJob.steps).toHaveLength(2);
      expect(buildJob.steps[0].name).toBe('Setup step');
      expect(buildJob.steps[1].name).toBe('Build step');
    });

    it('should merge env with job overriding template', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const buildJob = workflow.jobs['build'];

      expect(buildJob.env?.SHARED_ENV).toBe('from-template');
      expect(buildJob.env?.BUILD_FLAG).toBe('true');
    });

    it('should merge preJob and postJob steps with template steps first', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const buildJob = workflow.jobs['build'];

      expect(buildJob.preJob?.steps).toHaveLength(2);
      expect(buildJob.preJob?.steps?.[0].name).toBe('Template pre-job step');
      expect(buildJob.preJob?.steps?.[1].name).toBe('Build pre-job step');

      expect(buildJob.postJob?.steps).toHaveLength(2);
      expect(buildJob.postJob?.steps?.[0].name).toBe('Template post-job step');
      expect(buildJob.postJob?.steps?.[1].name).toBe('Build post-job step');
    });

    it('should concatenate system prompts (template + job)', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const buildJob = workflow.jobs['build'];

      expect(buildJob['system-prompt']).toContain('You are a setup agent.');
      expect(buildJob['system-prompt']).toContain('Build all the things.');
    });

    it('should inherit runs-on from template if not set on job', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const buildJob = workflow.jobs['build'];

      expect(buildJob['runs-on']).toBe('ubuntu-latest');
    });

    it('should remove dot-prefixed template jobs from the jobs map', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));

      expect(workflow.jobs['.setup']).toBeUndefined();
      expect(workflow.jobs['.prebuild']).toBeUndefined();
    });

    it('should leave standalone jobs untouched', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const standalone = workflow.jobs['standalone'];

      expect(standalone.steps).toHaveLength(1);
      expect(standalone.steps[0].name).toBe('Solo step');
    });

    it('should prepend template steps for jobs with only steps in template', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const testJob = workflow.jobs['test'];

      expect(testJob.steps).toHaveLength(2);
      expect(testJob.steps[0].name).toBe('Prebuild step');
      expect(testJob.steps[1].name).toBe('Test step');
    });

    it('should remove extends field after resolution', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));

      for (const job of Object.values(workflow.jobs)) {
        expect(job.extends).toBeUndefined();
      }
    });

    it('should apply multiple templates in order when extends is an array', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(FIXTURES_DIR, 'extends-workflow.yml'));
      const multiJob = workflow.jobs['multi'];

      expect(multiJob.steps).toHaveLength(3);
      expect(multiJob.steps[0].name).toBe('Setup step');
      expect(multiJob.steps[1].name).toBe('Prebuild step');
      expect(multiJob.steps[2].name).toBe('Multi step');
      expect(multiJob.env?.SHARED_ENV).toBe('from-template');
      expect(multiJob['runs-on']).toBe('ubuntu-latest');
    });

    it('should throw for unknown template reference', () => {
      expect(() =>
        parser.resolveExtends({
          jobs: {
            broken: { extends: '.nonexistent', steps: [{ run: 'echo hi' }] },
          },
        }),
      ).toThrow('template not found');
    });
  });

  describe('resolveImports', () => {
    const IMPORTS_DIR = resolve(FIXTURES_DIR, 'imports');

    it('should merge run-directory entries by path with the main workflow overriding metadata', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow['run-directory']?.description).toBe('Main workflow run files.');
      expect(workflow['run-directory']?.entries).toHaveLength(3);
      expect(workflow['run-directory']?.entries.find((entry) => entry.path === 'handoff.md')).toMatchObject({
        description: 'Main handoff description.',
        'produced-by': ['build'],
      });
      expect(workflow['run-directory']?.entries.find((entry) => entry.path === 'evidence')).toMatchObject({
        kind: 'directory',
      });
    });

    it('should reject unsafe run-directory paths', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'workflow-run-directory-invalid-'));
      const tmpFile = join(tmpDir, 'invalid.yml');
      writeFileSync(
        tmpFile,
        'name: Invalid\nrun-directory:\n  description: Invalid paths.\n  entries:\n    - path: ../outside.md\n      kind: file\n      description: Unsafe.\njobs:\n  build:\n    steps:\n      - run: echo build\n',
      );

      try {
        await expect(parser.parseWorkflowFile(tmpFile)).rejects.toThrow('safe relative paths');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should reject unknown producing jobs', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'workflow-run-directory-producer-'));
      const tmpFile = join(tmpDir, 'invalid.yml');
      writeFileSync(
        tmpFile,
        'name: Invalid\nrun-directory:\n  description: Invalid producer.\n  entries:\n    - path: report.md\n      kind: file\n      description: Report.\n      produced-by: [missing-job]\njobs:\n  build:\n    steps:\n      - run: echo build\n',
      );

      try {
        await expect(parser.parseWorkflowFile(tmpFile)).rejects.toThrow('Unknown producing job');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should accept declared artifacts on interactive steps', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'workflow-step-artifacts-'));
      const tmpFile = join(tmpDir, 'valid.yml');
      writeFileSync(
        tmpFile,
        'name: Valid\nrun-directory:\n  description: Step files.\n  entries:\n    - path: validation/report.md\n      kind: file\n      description: Validation report.\n      produced-by: [check]\njobs:\n  check:\n    steps:\n      - name: Check\n        artifacts: [validation/report.md]\n        interactiveRun: ./codex.sh\n',
      );

      try {
        const workflow = await parser.parseWorkflowFile(tmpFile);
        expect(workflow.jobs.check.steps[0].artifacts).toEqual(['validation/report.md']);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should reject step artifacts that are undeclared or attached to non-interactive steps', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'workflow-step-artifacts-invalid-'));
      const undeclaredFile = join(tmpDir, 'undeclared.yml');
      const nonInteractiveFile = join(tmpDir, 'non-interactive.yml');
      writeFileSync(
        undeclaredFile,
        'name: Invalid\njobs:\n  check:\n    steps:\n      - artifacts: [validation/report.md]\n        interactiveRun: ./codex.sh\n',
      );
      writeFileSync(
        nonInteractiveFile,
        'name: Invalid\nrun-directory:\n  description: Step files.\n  entries:\n    - path: validation/report.md\n      kind: file\n      description: Validation report.\njobs:\n  check:\n    steps:\n      - artifacts: [validation/report.md]\n        run: echo check\n',
      );

      try {
        await expect(parser.parseWorkflowFile(undeclaredFile)).rejects.toThrow(
          'Step artifact must reference a declared run-directory file',
        );
        await expect(parser.parseWorkflowFile(nonInteractiveFile)).rejects.toThrow(
          'Step artifacts are only supported for interactiveRun and customRun steps',
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should merge env from imported file with main overriding', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.env?.BASE_VAR).toBe('from-base');
      expect(workflow.env?.OVERRIDE_ME).toBe('main-value');
      expect(workflow.env?.MAIN_VAR).toBe('from-main');
    });

    it('should concatenate system-prompt (imported + main)', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow['system-prompt']).toContain('You are a base agent.');
      expect(workflow['system-prompt']).toContain('You are the main agent.');
      // Imported comes first
      const baseIdx = workflow['system-prompt']!.indexOf('base agent');
      const mainIdx = workflow['system-prompt']!.indexOf('main agent');
      expect(baseIdx).toBeLessThan(mainIdx);
    });

    it('should prepend imported pre.steps before main pre.steps', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.pre?.steps).toHaveLength(2);
      expect(workflow.pre!.steps![0].name).toBe('Base setup');
      expect(workflow.pre!.steps![1].name).toBe('Main setup');
    });

    it('should include imported pre.services', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.pre?.services).toHaveLength(1);
      expect(workflow.pre!.services![0].name).toBe('base-service');
    });

    it('should prepend imported post.steps before main post.steps', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.post?.steps).toHaveLength(2);
      expect(workflow.post!.steps![0].name).toBe('Base cleanup');
      expect(workflow.post!.steps![1].name).toBe('Main cleanup');
    });

    it('should include imported post.services', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.post?.services).toHaveLength(1);
      expect(workflow.post!.services![0].name).toBe('base-cleanup-service');
    });

    it('should inherit workflow-defined repair triage from an import', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.repair?.['system-prompt']).toBe('Triage the imported repair request.');
      expect(workflow.repair?.steps[0].name).toBe('Base repair triage');
    });

    it('should inherit isolation from an imported base', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.isolation).toBe('checkout');
    });

    it('rejects a removed worktree block in an imported file', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'import-worktree-'));
      writeFileSync(join(tmpDir, 'base.yml'), 'worktree:\n  afterCompleted:\n    steps:\n      - run: echo merge\n');
      writeFileSync(
        join(tmpDir, 'main.yml'),
        'imports: [./base.yml]\njobs:\n  work:\n    steps:\n      - run: echo work\n',
      );

      try {
        await expect(parser.parseWorkflowFile(join(tmpDir, 'main.yml'))).rejects.toThrow(`\`worktree:\` was removed`);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should make imported template jobs available for extends', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));
      const buildJob = workflow.jobs['build'];

      // Template jobs are resolved via extends, so build should have template steps prepended
      expect(buildJob.steps[0].name).toBe('Rebase step');
      expect(buildJob.steps[1].name).toBe('Install deps');
      expect(buildJob.steps[2].name).toBe('Prebuild step');
      expect(buildJob.steps[3].name).toBe('Build step');
    });

    it('should remove imports field after resolution', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.imports).toBeUndefined();
    });

    it('should remove imported template jobs from final jobs map', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'main.yml'));

      expect(workflow.jobs['.rebase']).toBeUndefined();
      expect(workflow.jobs['.prebuild']).toBeUndefined();
    });

    it('should throw for circular imports', async () => {
      await expect(parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'circular-a.yml'))).rejects.toThrow(
        'Circular import detected',
      );
    });

    it('should inherit max-workflows from imported base', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'config-inherit.yml'));

      expect(workflow['max-workflows']).toBe(3);
    });

    it('should let main override max-workflows from imported base', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'config-override.yml'));

      expect(workflow['max-workflows']).toBe(5);
    });

    it('should inherit keybindings from imported base', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'config-inherit.yml'));

      expect(workflow.keybindings?.STOP).toBe('Ctrl + Shift + C');
    });

    it('should let main override imported keybindings by action', async () => {
      const workflow = await parser.parseWorkflowFile(resolve(IMPORTS_DIR, 'config-override.yml'));

      expect(workflow.keybindings?.STOP).toBe('Ctrl + X');
    });

    it('should throw for nonexistent imported file', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'import-missing-'));
      const tmpFile = join(tmpDir, 'broken.yml');
      writeFileSync(
        tmpFile,
        'name: Broken\nimports:\n  - ./nonexistent.yml\njobs:\n  test:\n    steps:\n      - name: Test\n        run: echo test\n',
      );

      try {
        await expect(parser.parseWorkflowFile(tmpFile)).rejects.toThrow('not found');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('should lay imported and main runConfig defaults under agent steps only', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'import-run-config-'));
      writeFileSync(join(tmpDir, 'base.yml'), 'runConfig:\n  preset: dev\n  profile: base\njobs: {}\n');
      writeFileSync(
        join(tmpDir, 'main.yml'),
        [
          'imports: [./base.yml]',
          'runConfig: { profile: main }',
          'jobs:',
          '  work:',
          '    steps:',
          '      - run: echo shell',
          '      - customRun: { prompt: inherit }',
          '      - customRun: { prompt: own }',
          '        runConfig: { preset: marketing }',
          'post:',
          '  steps:',
          '    - customRun: { prompt: hook }',
          '',
        ].join('\n'),
      );

      try {
        const workflow = await parser.parseWorkflowFile(join(tmpDir, 'main.yml'));
        const [shell, inherit, own] = workflow.jobs.work!.steps;
        expect(shell!.runConfig).toBeUndefined();
        expect(inherit!.runConfig).toEqual({ preset: 'dev', profile: 'main' });
        expect(own!.runConfig).toEqual({ preset: 'marketing', profile: 'main' });
        expect(workflow.post?.steps?.[0]!.runConfig).toEqual({ preset: 'dev', profile: 'main' });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('child job definitions', () => {
    let directory: string;
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'workflow-children-'));
    });
    afterEach(() => {
      rmSync(directory, { recursive: true, force: true });
    });
    const lead = {
      children: ['review'],
      'acceptance-criteria': { accuracy: { description: 'Claims are supported.', 'verified-by': 'review' } },
      completion: {},
      steps: [{ customRun: { prompt: 'draft' } }],
    };
    const review = { steps: [{ customRun: { prompt: 'review' } }] };
    async function parse(definition: unknown) {
      const path = join(directory, 'workflow.yml');
      writeFileSync(path, JSON.stringify(definition));
      return await parser.parseWorkflowFile(path);
    }

    it('keeps main-declared criteria and a separate unscheduled child catalog', async () => {
      const workflow = await parse({
        jobs: { draft: lead },
        'child-jobs': { review: { ...review, 'max-failures': 2 } },
      });
      expect(parser.resolveJobOrder(workflow.jobs, null)).toEqual(['draft']);
      expect(workflow['child-jobs']?.review).toEqual({ ...review, 'max-failures': 2 });
      expect(workflow.jobs.draft['acceptance-criteria']).toEqual(lead['acceptance-criteria']);
      expect(workflow.jobs.draft.completion).toEqual({ 'max-continuations': 3 });
      expect(parser.resolveJobOrder((await parse({ jobs: {}, 'child-jobs': { review } })).jobs, null)).toEqual([]);
    });

    it('resolves imported job paths against the declaring file and layers job config before step config', async () => {
      mkdirSync(join(directory, 'library'));
      writeFileSync(
        join(directory, 'library', 'base.yml'),
        JSON.stringify({
          runConfig: { preset: 'dev', profile: 'imported' },
          jobs: {},
          'child-jobs': {
            review: {
              ...review,
              instructions: './review.md',
              tools: './tools',
              inputs: { count: { type: 'number', default: 2 }, focus: { required: true } },
              runConfig: { preset: 'help', model: 'child/model' },
              steps: [{ runConfig: { profile: 'step' }, customRun: { prompt: 'review' } }],
            },
          },
        }),
      );
      const workflow = await parse({
        imports: ['./library/base.yml'],
        runConfig: { profile: 'main' },
        jobs: { draft: { ...lead, instructions: './lead.md', runConfig: { preset: 'marketing' } } },
      });
      expect(workflow.jobs.draft.instructions).toBe(join(directory, 'lead.md'));
      expect(workflow.jobs.draft.steps[0].runConfig).toEqual({ preset: 'marketing', profile: 'main' });
      const child = workflow['child-jobs']!.review!;
      expect(child.instructions).toBe(join(directory, 'library', 'review.md'));
      expect(child.tools).toBe(join(directory, 'library', 'tools'));
      expect(child.steps[0].runConfig).toEqual({ preset: 'help', profile: 'step', model: 'child/model' });
      expect(child.inputs?.focus?.type).toBe('string');
      expect(child.inputs?.count?.default).toBe(2);
    });

    it('allows child definitions to reuse dot-prefixed templates without scheduling them', async () => {
      const workflow = await parse({
        jobs: {
          '.helper': {
            instructions: './shared.md',
            runConfig: { preset: 'help', profile: 'base' },
            'max-failures': 2,
            steps: [],
          },
          draft: lead,
        },
        'child-jobs': { review: { ...review, extends: '.helper', runConfig: { profile: 'review' } } },
      });
      expect(Object.keys(workflow.jobs)).toEqual(['draft']);
      expect(workflow['child-jobs']?.review.instructions).toBe(join(directory, 'shared.md'));
      expect(workflow['child-jobs']?.review.steps[0].runConfig).toEqual({ preset: 'help', profile: 'review' });
      expect(workflow['child-jobs']?.review['max-failures']).toBe(2);
    });

    it('rejects colliding imports instead of silently choosing a child definition', async () => {
      writeFileSync(join(directory, 'library.yml'), JSON.stringify({ jobs: {}, 'child-jobs': { review } }));
      await expect(
        parse({ imports: ['./library.yml'], jobs: { draft: lead }, 'child-jobs': { review } }),
      ).rejects.toThrow('Duplicate child job');
      await expect(parse({ jobs: { review }, 'child-jobs': { review } })).rejects.toThrow(
        'collides with a scheduled job',
      );
    });

    it.each([
      [{ ...lead, children: ['missing'] }, { review }, 'unknown child job'],
      [
        { ...lead, 'acceptance-criteria': { accuracy: { description: 'Proof.', 'verified-by': 'missing' } } },
        { review },
        'must name an allowed child',
      ],
      [lead, { review: { ...review, needs: 'draft' } }, 'cannot declare needs'],
      [lead, { review: { ...review, children: ['other'] } }, 'nested children'],
      [{ ...lead, 'max-failures': 2 }, { review }, 'only child jobs take'],
      [{ ...lead, steps: [{ run: 'echo not-an-agent' }] }, { review }, 'exactly one agent step'],
      [
        { ...lead, steps: [{ customRun: { prompt: 'draft' }, 'continue-on-error': true }] },
        { review },
        'continue-on-error',
      ],
      [lead, { review: { steps: [{ run: 'echo no-editorial-verdict' }] } }, 'requires an agent verifier'],
    ])('rejects invalid verifier or execution references %#', async (draft, children, message) => {
      await expect(parse({ jobs: { draft }, 'child-jobs': children })).rejects.toThrow(message as string);
    });

    it('rejects max-failures on the repair job, which spawns no lead', async () => {
      await expect(
        parse({
          jobs: { draft: lead },
          'child-jobs': { review },
          repair: { 'max-failures': 2, steps: [{ run: 'echo triage' }] },
        }),
      ).rejects.toThrow('The repair job declares max-failures');
    });

    it('validates criterion artifact references and child artifact producers', async () => {
      const criterion = { description: 'Review report.', 'verified-by': 'review', artifacts: ['report.md'] };
      const definition = {
        jobs: { draft: { ...lead, 'acceptance-criteria': { accuracy: criterion } } },
        'child-jobs': { review },
      };
      await expect(parse(definition)).rejects.toThrow('undeclared artifact');
      const workflow = await parse({
        ...definition,
        'run-directory': {
          description: 'Deliverables.',
          entries: [{ path: 'report.md', kind: 'file', description: 'Report.', 'produced-by': ['review'] }],
        },
      });
      expect(workflow.jobs.draft['acceptance-criteria']?.accuracy?.artifacts).toEqual(['report.md']);
    });

    it('resolves imported run-directory declarations before validating local child step artifacts', async () => {
      writeFileSync(
        join(directory, 'artifacts.yml'),
        JSON.stringify({
          jobs: {},
          'run-directory': {
            description: 'Outputs.',
            entries: [{ path: 'report.md', kind: 'file', description: 'Report.' }],
          },
        }),
      );
      const workflow = await parse({
        imports: ['./artifacts.yml'],
        jobs: { draft: lead },
        'child-jobs': { review: { steps: [{ artifacts: ['report.md'], customRun: { prompt: 'review' } }] } },
      });
      expect(workflow['child-jobs']?.review.steps[0].artifacts).toEqual(['report.md']);
    });

    it('bounds criterion definitions so status tables can preserve every key', () => {
      const criterion = { description: 'Review claims.', 'verified-by': 'review' };
      expect(
        S.decodeUnknownResult(AcceptanceCriterionSchema)({ ...criterion, description: 'x'.repeat(513) })._tag ===
          'Success',
      ).toBe(false);
      expect(
        S.decodeUnknownResult(JobSchema)({
          ...lead,
          'acceptance-criteria': Object.fromEntries(
            Array.from({ length: 33 }, (_, i) => [`criterion-${i}`, criterion]),
          ),
        })._tag === 'Success',
      ).toBe(false);
      expect(
        S.decodeUnknownResult(JobSchema)({ ...lead, 'acceptance-criteria': { ['x'.repeat(129)]: criterion } })._tag ===
          'Success',
      ).toBe(false);
      expect(
        S.decodeUnknownResult(JobSchema)({
          ...lead,
          'acceptance-criteria': Object.fromEntries(
            Array.from({ length: 32 }, (_, i) => [`criterion-${i}`, { ...criterion, description: '界'.repeat(512) }]),
          ),
        })._tag === 'Success',
      ).toBe(false);
    });

    it('rejects old round spelling rather than silently changing the continuation budget', async () => {
      await expect(
        parse({ jobs: { draft: { ...lead, completion: { 'max-rounds': 3 } } }, 'child-jobs': { review } }),
      ).rejects.toThrow('max-rounds');
    });

    it('validates typed defaults and options without changing launch input semantics', () => {
      expect(S.decodeUnknownSync(ChildJobInputSchema)({ type: 'boolean', default: false })).toEqual({
        type: 'boolean',
        default: false,
      });
      expect(S.decodeUnknownResult(ChildJobInputSchema)({ type: 'number', default: '2' })._tag === 'Success').toBe(
        false,
      );
      expect(
        S.decodeUnknownResult(ChildJobInputSchema)({ type: 'string', options: ['one'], default: 'two' })._tag ===
          'Success',
      ).toBe(false);
      expect(
        S.decodeUnknownResult(ChildJobInputSchema)({ type: 'number', options: [1, 'two'] })._tag === 'Success',
      ).toBe(false);
      expect(S.decodeUnknownResult(ChildJobInputSchema)({ default: 'x'.repeat(4097) })._tag === 'Success').toBe(false);
    });
  });

  describe('loadSecrets', () => {
    let secretsDir: string;
    let secretsPath: string;

    beforeEach(() => {
      secretsDir = mkdtempSync(SECRETS_TMP_PREFIX);
      secretsPath = join(secretsDir, SECRETS_FILENAME);
    });

    afterEach(() => {
      rmSync(secretsDir, { recursive: true, force: true });
    });

    it('should return empty map for nonexistent file', async () => {
      const secrets = await parser.loadSecrets(NONEXISTENT_SECRETS);

      expect(secrets.size).toBe(0);
    });

    it('should parse key=value pairs from a dotenv file', async () => {
      writeFileSync(secretsPath, SECRETS_CONTENT, 'utf-8');

      const secrets = await parser.loadSecrets(secretsPath);

      expect(secrets.size).toBe(SECRETS_EXPECTED_COUNT);
      expect(secrets.get(SECRETS_DB_HOST_KEY)).toBe(SECRETS_DB_HOST_VALUE);
      expect(secrets.get(SECRETS_DB_PORT_KEY)).toBe(SECRETS_DB_PORT_VALUE);
      expect(secrets.get(SECRETS_API_KEY_KEY)).toBe(SECRETS_API_KEY_VALUE);
    });

    it('should skip malformed lines without equals sign', async () => {
      writeFileSync(secretsPath, MALFORMED_SECRETS_CONTENT, 'utf-8');

      const secrets = await parser.loadSecrets(secretsPath);

      expect(secrets.size).toBe(MALFORMED_SECRETS_EXPECTED_COUNT);
      expect(secrets.get(MALFORMED_VALID_KEY)).toBe(MALFORMED_VALID_VALUE);
      expect(secrets.get(MALFORMED_ALSO_VALID_KEY)).toBe(MALFORMED_ALSO_VALID_VALUE);
    });
  });
});
