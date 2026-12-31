/**
 * E2E tests for `run` step secrets
 *
 * Covers `secrets` resolved from the launch's Po profile into a run step's
 * child alone: validation, the direct spawn, output redaction, dry runs, and
 * failing closed whenever the values cannot be resolved.
 */
/// <reference types="node" />
import { tmpdir } from 'node:os';

import { Schema as S } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StepSchema } from '../../../src/schemas/workflowEngine';
import type { Step } from '../../../src/schemas/workflowEngine';
import { RunWorkflowInputSchema } from '../../../src/schemas/workflowTools';
import { RunDirectoryService } from '../../../src/services/RunDirectoryService';
import { StepRunnerService } from '../../../src/services/StepRunnerService';
import type {
  InterpolationContext,
  StepExecutor,
  StepRunOptions,
  StepSecretResolver,
} from '../../../src/services/workflowEngine/type';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

const SECRET = 'hunter2-SENTINEL';
const REDACTED = '[redacted]';

function createRuntime() {
  return createTestWorkflowRuntime({
    cwd: tmpdir(),
    homeDirectory: tmpdir(),
    temporaryDirectory: tmpdir(),
    baseEnvironment: { ...process.env },
  });
}

function context(): InterpolationContext {
  return { inputs: new Map(), matrix: {}, secrets: new Map(), env: {} };
}

function options(overrides: Partial<StepRunOptions> = {}): StepRunOptions {
  return { dryRun: false, continueOnError: false, workflowDir: tmpdir(), ...overrides };
}

function runner(resolveSecrets?: StepSecretResolver, executor?: StepExecutor) {
  const lines: string[] = [];
  const runtime = createRuntime();
  const service = new StepRunnerService(
    runtime,
    new WorkflowParserService(runtime),
    {
      info: (message: string) => lines.push(message),
      error: (message: string) => lines.push(message),
      warn: (message: string) => lines.push(message),
    },
    new RunDirectoryService(runtime),
    false,
    executor,
    resolveSecrets,
  );
  return { service, lines, runtime };
}

function step(run: string, overrides: Partial<Step> = {}): Step {
  return { name: 'Post', run, secrets: ['API_TOKEN'], ...overrides };
}

describe('run step secrets validation', () => {
  it('accepts secrets on a plain run step', () => {
    // Arrange
    const input = { run: 'echo hi', secrets: ['API_TOKEN', 'API_USER'] };

    // Act
    const parsed = S.decodeUnknownResult(StepSchema)(input);

    // Assert
    expect(parsed._tag === 'Success').toBe(true);
  });

  it.each([
    ['an interactiveRun', { interactiveRun: 'claude', secrets: ['API_TOKEN'] }],
    ['a customRun', { customRun: { prompt: 'Do it' }, secrets: ['API_TOKEN'] }],
    ['a run beside a customRun', { run: 'echo hi', customRun: { prompt: 'Do it' }, secrets: ['API_TOKEN'] }],
  ])('rejects secrets on %s step', (_label, input) => {
    // Arrange, Act
    const parsed = S.decodeUnknownResult(StepSchema)(input);

    // Assert
    expect(parsed._tag === 'Success').toBe(false);
    expect(parsed._tag === 'Failure' ? parsed.failure.message : '').toContain(
      'secrets are only supported on run steps.',
    );
  });

  it('rejects a secret name that is not an environment variable name', () => {
    // Arrange, Act
    const parsed = S.decodeUnknownResult(StepSchema)({ run: 'echo hi', secrets: ['api-token'] });

    // Assert
    expect(parsed._tag === 'Success').toBe(false);
  });

  it('accepts a launch profile on the run tool', () => {
    // Arrange, Act
    const parsed = S.decodeUnknownSync(RunWorkflowInputSchema)({
      workflowPath: 'a.workflow.yml',
      profile: 'receiptnote-us-smb',
    });

    // Assert
    expect(parsed.profile).toBe('receiptnote-us-smb');
  });
});

describe('run step secrets at step start', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives the child the values from the launch profile and redacts them from output', async () => {
    // Arrange
    const resolve = vi.fn<StepSecretResolver>().mockResolvedValue({ API_TOKEN: SECRET });
    const { service, lines, runtime } = runner(resolve);
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    const passed = await service.runStep(step('echo "token=$API_TOKEN"; echo "$API_TOKEN" >&2'), context(), options());

    // Assert
    expect(passed).toBe(true);
    expect(resolve).toHaveBeenCalledWith({ cwd: runtime.cwd, profile: 'receiptnote-us-smb', names: ['API_TOKEN'] });
    expect(lines).toContain(`token=${REDACTED}`);
    expect(lines).toContain(REDACTED);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it("prefers the step's own runConfig.profile over the launch profile", async () => {
    // Arrange
    const resolve = vi.fn<StepSecretResolver>().mockResolvedValue({ API_TOKEN: SECRET });
    const { service } = runner(resolve);
    service.useCommandTemplates({ profile: 'launch-profile' });

    // Act
    await service.runStep(step('true', { runConfig: { profile: 'step-profile' } }), context(), options());

    // Assert
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ profile: 'step-profile' }));
  });

  it('hands every step the launch profile as its default runConfig.profile', async () => {
    // Arrange
    const { service, lines } = runner();
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    await service.runStep({ name: 'Show', run: 'echo "$WORKFLOW_RUN_CONFIG"' }, context(), options());

    // Assert
    expect(lines).toContain(JSON.stringify({ profile: 'receiptnote-us-smb' }));
  });

  it('spawns directly instead of through a host executor', async () => {
    // Arrange
    const command = vi.fn<NonNullable<StepExecutor['command']>>();
    const { service } = runner(vi.fn<StepSecretResolver>().mockResolvedValue({ API_TOKEN: SECRET }), { command });
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    const passed = await service.runStep(step('test "$API_TOKEN" = "hunter2-SENTINEL"'), context(), options());

    // Assert
    expect(passed).toBe(true);
    expect(command).not.toHaveBeenCalled();
  });

  it('redacts a value split across output chunks', async () => {
    // Arrange
    const { service, lines } = runner(vi.fn<StepSecretResolver>().mockResolvedValue({ API_TOKEN: SECRET }));
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    await service.runStep(step("printf 'hunter2-'; sleep 0.2; printf 'SENTINEL tail'"), context(), options());

    // Assert
    expect(lines).toContain(`${REDACTED} tail`);
    // The echoed command holds the literal on purpose; only its output must be clean.
    expect(lines.filter((line) => !line.includes('$ printf')).join('\n')).not.toContain('SENTINEL');
  });

  it('redacts the URL-encoded and JSON-escaped forms of a value', async () => {
    // Arrange
    const value = 'p@ss "word"';
    const { service, lines } = runner(vi.fn<StepSecretResolver>().mockResolvedValue({ API_TOKEN: value }));
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    await service.runStep(step(`echo 'url=p%40ss%20%22word%22'; echo 'json=p@ss \\"word\\"'`), context(), options());

    // Assert
    expect(lines).toContain(`url=${REDACTED}`);
    expect(lines).toContain(`json=${REDACTED}`);
  });

  it('prints secret names, never values, on a dry run', async () => {
    // Arrange
    const resolve = vi.fn<StepSecretResolver>();
    const { service, lines } = runner(resolve);
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    const passed = await service.runStep(
      step('echo hi', { secrets: ['API_TOKEN', 'API_USER'] }),
      context(),
      options({ dryRun: true }),
    );

    // Assert
    expect(passed).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('secrets: API_TOKEN, API_USER');
  });
});

describe('run step secrets failing closed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fails the step when this host has no resolver', async () => {
    // Arrange
    const { service, lines } = runner();
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    const passed = await service.runStep(step('echo ran'), context(), options());

    // Assert
    expect(passed).toBe(false);
    expect(lines.join('\n')).toContain('profile secrets are unavailable for step "Post"');
    expect(lines).not.toContain('ran');
  });

  it('fails the step when no profile applies', async () => {
    // Arrange
    const resolve = vi.fn<StepSecretResolver>();
    const { service } = runner(resolve);

    // Act
    const passed = await service.runStep(step('echo ran'), context(), options());

    // Assert
    expect(passed).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('fails the step with a generic reason when the resolver throws', async () => {
    // Arrange
    const resolve = vi.fn<StepSecretResolver>().mockRejectedValue(new Error(`alias API_TOKEN bad: ${SECRET}`));
    const { service, lines } = runner(resolve);
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });

    // Act
    const passed = await service.runStep(step('echo ran'), context(), options());

    // Assert
    expect(passed).toBe(false);
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(lines.join('\n')).toContain('profile secrets are unavailable');
  });

  it('fails a hosted step that declares secrets without resolving them', async () => {
    // Arrange
    const resolve = vi.fn<StepSecretResolver>();
    const { service } = runner(resolve, { custom: vi.fn() });
    service.useCommandTemplates({ profile: 'receiptnote-us-smb' });
    const hosted: Step = { name: 'Agent', customRun: { prompt: 'Do it' }, secrets: ['API_TOKEN'] };

    // Act
    const passed = await service.runStep(hosted, context(), options());

    // Assert
    expect(passed).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('carries on past the failure when the step continues on error', async () => {
    // Arrange
    const { service } = runner();

    // Act
    const passed = await service.runStep(step('echo ran', { 'continue-on-error': true }), context(), options());

    // Assert
    expect(passed).toBe(true);
  });
});
