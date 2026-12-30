import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import * as harnessContext from '../../src/builders/cli/harnessContext';
import * as initCommand from '../../src/cli/commands/init';
import * as syncCommand from '../../src/cli/commands/sync';
import { parseHarnessArgs } from '../../src/cli/options';
import * as telemetryModule from '../../src/composition/runtimeLogSinkTelemetry';
import { CliApp } from '../../src/exports/cliApp';

const findRepositoryRoot = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('repository discovery should not run for init');
  }),
);

vi.mock('../../src/exports/repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/exports/repository')>()),
  findRepositoryRoot,
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('raw CLI entry dispatch', () => {
  it.each([undefined, { AGENT_TELEMETRY_DISABLED: '1' }])(
    'creates owned telemetry from the admitted environment and reuses it: %j',
    async (environment) => {
      const options = {
        ...parseHarnessArgs(['--explain', '--log-level', 'warn']).options,
        repoRoot: process.cwd(),
        environment,
      };
      const recorder: telemetryModule.HarnessTelemetry = {
        runInSpan: (_name, _attributes, run) => run(),
        recordError: vi.fn(async () => undefined),
        recordWarning: async () => undefined,
        recordEvent: async () => undefined,
        flush: async () => undefined,
        shutdown: vi.fn(async () => undefined),
      };
      const create = vi.spyOn(telemetryModule, 'createHarnessTelemetry').mockReturnValue(recorder);
      const stop = new Error('stop after telemetry admission');
      vi.spyOn(harnessContext, 'buildHarnessContext').mockRejectedValue(stop);
      const app = new CliApp();
      await expect(app.runHarness(options)).rejects.toBe(stop);
      await expect(app.runHarness(options)).rejects.toBe(stop);
      expect(create).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledWith({
        env: environment ?? cliHost.runtime.environment ?? {},
        cwd: options.cwd,
        deferSpans: true,
        minimumLogLevel: 'warn',
      });
      await app.shutdown();
      expect(recorder.shutdown).toHaveBeenCalledOnce();
    },
  );

  it('does not shut down telemetry supplied by the caller', async () => {
    const shutdown = vi.fn(async () => undefined);
    const create = vi.spyOn(telemetryModule, 'createHarnessTelemetry');
    const app = new CliApp({
      shutdown,
      runInSpan: (_name, _attributes, run) => run(),
      recordError: async () => undefined,
      recordWarning: async () => undefined,
      recordEvent: async () => undefined,
      flush: async () => undefined,
    });
    await app.shutdown();
    expect(shutdown).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
  it('dispatches init before repository discovery', async () => {
    const execute = vi.spyOn(initCommand, 'runInit').mockResolvedValue(0);

    await expect(new CliApp().run(['init'])).resolves.toBe(0);
    expect(execute).toHaveBeenCalledWith(['init'], undefined, undefined, undefined, { force: false });
    expect(findRepositoryRoot).not.toHaveBeenCalled();
  });

  it('advertises init and sync, but not the private build step', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(new CliApp().run(['--help'])).resolves.toBe(0);
    const help = write.mock.calls.flat().join('');
    expect(help).toContain('po init');
    expect(help).toContain('po sync');
    expect(help).not.toContain('po build');
  });

  it('dispatches sync to its command', async () => {
    const execute = vi.spyOn(syncCommand, 'synchronize').mockResolvedValue(0);

    await expect(new CliApp({} as never).run(['sync', '--check'])).resolves.toBe(0);

    expect(execute).toHaveBeenCalledWith(['sync', '--check'], undefined, undefined, undefined, {
      parsed: expect.objectContaining({ check: true }),
    });
    expect(findRepositoryRoot).not.toHaveBeenCalled();
  });

  it('passes the removed automation flag to the web console', async () => {
    const web = vi.spyOn(await import('../../src/cli/commands/web'), 'runPoWeb').mockResolvedValue(0);
    // Bare `po` sets up an empty home first, so never point it at the person's own.
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-cli-prepared-home-')));
    fs.mkdirSync(path.join(home, 'build/web/key'), { recursive: true });
    fs.writeFileSync(path.join(home, 'build/current.json'), JSON.stringify({ webKey: 'key' }));
    fs.writeFileSync(path.join(home, 'build/web/key/build.json'), '{}');
    vi.stubEnv('PO_HOME', home);

    try {
      await expect(new CliApp().run(['--automation', 'run this'])).resolves.toBe(0);
      expect(web).toHaveBeenCalledWith(['--automation', 'run this']);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses repository defaults while honoring environment and flag overrides', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-cli-default-mode-')));
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(
      path.join(root, '.po', 'presets.yaml'),
      'layers: {}\ndefaultPreset: minimal\npreset:\n  minimal: []\n  copilot: []\n  dev: []\n',
    );
    fs.writeFileSync(
      path.join(root, '.po', 'domains.yaml'),
      'defaultDomains: [development, qa]\ndomains:\n  development:\n    plugins: []\n  qa:\n    plugins: []\naliases: {}\n',
    );
    const previousRoot = process.env.PO_ROOT;
    const previousMode = process.env.PO_PRESET;
    const previousDomains = process.env.PO_DOMAINS;
    process.env.PO_ROOT = root;
    delete process.env.PO_PRESET;
    delete process.env.PO_DOMAINS;
    const stop = new Error('stop after options resolution');
    const app = new CliApp({
      runInSpan: async (_name: string, _attributes: unknown, run: () => Promise<number>) => run(),
    } as never);
    const buildContext = vi.spyOn(harnessContext, 'buildHarnessContext').mockRejectedValue(stop);

    try {
      await expect(app.run(['--cwd', root, '--explain'])).rejects.toBe(stop);
      expect(buildContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ repoRoot: root, preset: 'minimal', domains: ['development', 'qa'] }),
        expect.any(Object),
      );

      process.env.PO_PRESET = 'copilot';
      process.env.PO_DOMAINS = 'marketing';
      await expect(app.run(['--cwd', root, '--explain'])).rejects.toBe(stop);
      expect(buildContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ preset: 'copilot', domains: ['marketing'] }),
        expect.any(Object),
      );

      await expect(app.run(['--cwd', root, '--explain', '--preset', 'dev', '--domains', 'product,pm'])).rejects.toBe(
        stop,
      );
      expect(buildContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ preset: 'dev', domains: ['product', 'pm'] }),
        expect.any(Object),
      );
      expect(findRepositoryRoot).not.toHaveBeenCalled();
    } finally {
      if (previousRoot === undefined) delete process.env.PO_ROOT;
      else process.env.PO_ROOT = previousRoot;
      if (previousMode === undefined) delete process.env.PO_PRESET;
      else process.env.PO_PRESET = previousMode;
      if (previousDomains === undefined) delete process.env.PO_DOMAINS;
      else process.env.PO_DOMAINS = previousDomains;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
