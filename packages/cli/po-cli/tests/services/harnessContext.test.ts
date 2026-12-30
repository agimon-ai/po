import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { inlineProfile } from '@agimon-ai/po-config/profiles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { buildHarnessContext } from '../../src/builders/cli/harnessContext';
import { HARNESS_EVENT, type HarnessTelemetry } from '../../src/composition/runtimeLogSinkTelemetry';
import * as telemetryModule from '../../src/composition/runtimeLogSinkTelemetry';
import type { HarnessOptions } from '../../src/composition/types/harness';

describe('buildHarnessContext', () => {
  let root: string;

  function options(overrides: Partial<HarnessOptions> = {}): HarnessOptions {
    return {
      repoRoot: root,
      cwd: root,
      domains: ['development'],
      preset: 'copilot',
      explain: false,
      pluginDirectories: [],
      additionalDirectories: [],
      allowProtectedWrites: false,
      mcp: false,
      agents: false,
      launch: {},
      homeDirectory: path.join(root, 'home'),
      environment: {},
      ...overrides,
    };
  }

  function telemetry() {
    const recordError = vi.fn(async (_event: string, _error: unknown, _attributes?: unknown) => undefined);
    const recorder: HarnessTelemetry = {
      recordError,
      recordWarning: async () => undefined,
      recordEvent: async () => undefined,
      runInSpan: (_name, _attributes, callback) => callback(),
      flush: async () => undefined,
      shutdown: async () => undefined,
    };
    return Object.assign(recorder, { recordError });
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-harness-context-')));
    fs.mkdirSync(path.join(root, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.po', 'domains.yaml'),
      'domains:\n  development:\n    plugins: []\naliases: {}\n',
    );
    fs.writeFileSync(path.join(root, '.po', 'presets.yaml'), 'layers: {}\npreset:\n  copilot: []\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([undefined, { ADMITTED_ONLY: 'yes' }])(
    'uses the same admitted environment for default telemetry and context: %j',
    async (environment) => {
      vi.stubEnv('PO_ADMISSION_TEST', 'host-only');
      const recorder = telemetry();
      const create = vi.spyOn(telemetryModule, 'createHarnessTelemetry').mockReturnValue(recorder);
      const context = await buildHarnessContext(options({ environment }));
      try {
        expect(create).toHaveBeenCalledWith({ cwd: root, env: environment ?? process.env });
        expect(context.environment.PO_ADMISSION_TEST).toBe(environment === undefined ? 'host-only' : undefined);
        expect(context.environment.ADMITTED_ONLY).toBe(environment?.ADMITTED_ONLY);
        expect(environment).toEqual(environment === undefined ? undefined : { ADMITTED_ONLY: 'yes' });
      } finally {
        await context.cleanup();
      }
    },
  );

  it('records a configuration failure when the working directory is missing', async () => {
    const recorder = telemetry();
    const cwd = path.join(root, 'missing');

    await expect(buildHarnessContext(options({ cwd }), recorder)).rejects.toThrow(
      `Working directory does not exist: ${cwd}`,
    );
    expect(recorder.recordError).toHaveBeenCalledWith(HARNESS_EVENT.configLoadFailed, expect.any(Error), {
      'harness.phase': 'resolve_config',
      'harness.preset': 'copilot',
      'harness.domain_count': 1,
    });
  });

  it('refuses a working directory that is a file', async () => {
    const cwd = path.join(root, 'file.txt');
    fs.writeFileSync(cwd, '');

    await expect(buildHarnessContext(options({ cwd }), telemetry())).rejects.toThrow(
      `Working directory does not exist: ${cwd}`,
    );
  });

  it('removes staged resources and records the profile when the context cannot be finished', async () => {
    fs.mkdirSync(path.join(root, 'agents', 'ada'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'ada', 'profile.md'), 'Title: Editor');
    fs.writeFileSync(path.join(root, '.po', 'profiles.yaml'), 'profiles:\n  writer:\n    persona: agents/ada\n');
    const recorder = telemetry();
    const staged: string[] = [];
    const createFiles = cliHost.files.bind(cliHost);
    vi.spyOn(cliHost, 'files').mockImplementation((cwd) => {
      const files = createFiles(cwd);
      const createTempDir = files.createTempDir.bind(files);
      vi.spyOn(files, 'createTempDir').mockImplementation(async (prefix, context) => {
        const result = await createTempDir(prefix, context);
        if (result.ok) staged.push(result.value);
        return result;
      });
      return files;
    });
    const writeFile = cliHost.hostControlFiles.writeFile.bind(cliHost.hostControlFiles);
    vi.spyOn(cliHost.hostControlFiles, 'writeFile').mockImplementation(async (file, data, options) => {
      if (typeof file === 'string' && file.endsWith('persona.md')) throw new Error('persona write failed');
      return writeFile(file, data, options as never);
    });

    await expect(buildHarnessContext(options({ profile: 'writer' }), recorder)).rejects.toThrow('persona write failed');
    expect(staged).toHaveLength(1);
    expect(fs.existsSync(staged[0]!)).toBe(false);
    expect(recorder.recordError).toHaveBeenCalledWith(HARNESS_EVENT.contextBuildFailed, expect.any(Error), {
      'harness.phase': 'build_context',
      'harness.preset': 'copilot',
      'harness.profile': 'writer',
    });
  });

  it('stages a persona file, caches skills in the owned resource directory, and preserves the UI viewer', async () => {
    fs.mkdirSync(path.join(root, 'agents', 'ada'), { recursive: true });
    fs.writeFileSync(path.join(root, 'agents', 'ada', 'profile.md'), 'Title: Editor');
    fs.writeFileSync(path.join(root, '.po', 'profiles.yaml'), 'profiles:\n  writer:\n    persona: agents/ada\n');
    const resourceDirectory = path.join(root, 'resources');
    fs.mkdirSync(resourceDirectory);

    const context = await buildHarnessContext(
      options({ profile: 'writer', resourceDirectory, environment: { MCP_UI_VIEWER: 'inline' } }),
      telemetry(),
    );
    try {
      expect(context.profile).toBe('writer');
      expect(context.personaDirectory).toBe('agents/ada');
      expect(context.personaRoot).toBe(root);
      expect(context.environment.MCP_UI_VIEWER).toBe('inline');
      expect(context.resources.temporaryDirectory).toBe(resourceDirectory);
      const persona = path.join(resourceDirectory, 'persona.md');
      expect(fs.readFileSync(persona, 'utf8')).toContain('Editor');
      expect(fs.statSync(persona).mode & 0o777).toBe(0o600);
    } finally {
      await context.cleanup();
    }
  });
  it('stages a resolved source persona and environment without a file profile', async () => {
    const definition = inlineProfile({
      name: 'mailbox',
      source: 'synthetic',
      files: { 'profile.md': 'Title: Mailbox operator' },
      env: { REGION: 'au' },
    });
    const outcome = { intent: { kind: 'named' as const, name: 'mailbox' }, resolvedProfile: 'mailbox' };
    const context = await buildHarnessContext(options({ profile: 'mailbox' }), telemetry(), { outcome, definition });
    try {
      expect(context.profile).toBe('mailbox');
      expect(context.environment.REGION).toBe('au');
      expect(context.initialProfileOutcome).toBe(outcome);
      expect(fs.readFileSync(path.join(context.resources.temporaryDirectory, 'persona.md'), 'utf8')).toContain(
        'Mailbox operator',
      );
    } finally {
      await context.cleanup();
    }
  });

  it('uses a completed None outcome without retrying a missing configured profile', async () => {
    const outcome = { intent: { kind: 'none' as const } };
    const context = await buildHarnessContext(options({ profile: 'missing' }), telemetry(), { outcome });
    try {
      expect(context.profile).toBeUndefined();
      expect(context.initialProfileOutcome).toBe(outcome);
      expect(fs.existsSync(path.join(context.resources.temporaryDirectory, 'persona.md'))).toBe(false);
    } finally {
      await context.cleanup();
    }
  });
});
