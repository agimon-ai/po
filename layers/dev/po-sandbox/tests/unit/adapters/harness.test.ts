import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { detectEngine, ensureImage } from '../../../src/services/harness';
import type { EngineCaptureResult, EngineProcessRunner } from '../../../src/types/sandboxHarness';
import { path } from '../../hostPath';

function runner(probe: (command: string, args: string[]) => EngineCaptureResult | undefined, exitCode = 0) {
  return {
    run: vi.fn<EngineProcessRunner['run']>(async () => exitCode),
    capture: vi.fn<EngineProcessRunner['capture']>(async (command, args) => probe(command, args)),
  };
}

describe('detectEngine', () => {
  it('honors a configured engine and rejects an unknown one', async () => {
    const probe = runner(() => undefined);

    await expect(detectEngine(probe, { PO_SANDBOX_ENGINE: 'podman' })).resolves.toBe('podman');
    await expect(detectEngine(probe, { PO_SANDBOX_ENGINE: 'lxc' })).rejects.toThrow('PO_SANDBOX_ENGINE must be one of');
  });

  it('picks the first engine that answers its version probe', async () => {
    const probe = runner((command) => (command === 'nerdctl' ? { exitCode: 0, stdout: '' } : undefined));

    await expect(detectEngine(probe, {})).resolves.toBe('nerdctl');
  });

  it('reports a missing engine', async () => {
    await expect(
      detectEngine(
        runner(() => undefined),
        {},
      ),
    ).rejects.toThrow('No container engine found');
  });
});

describe('ensureImage', () => {
  const fs = createNodePlatform().env(process.cwd());
  const definition = { tag: 'po-sandbox:1.2.3', dockerfile: 'FROM scratch', files: { 'extra.txt': 'x' } };

  it('reuses an image the engine already has', async () => {
    const engine = runner(() => ({ exitCode: 0, stdout: '' }));

    await expect(ensureImage(path, fs, engine, 'docker', '1.2.3', undefined, definition)).resolves.toBe(
      'po-sandbox:1.2.3',
    );
    expect(engine.run).not.toHaveBeenCalled();
  });

  it('builds a missing image and reports a failed build', async () => {
    const progress = vi.fn();
    const built = runner(() => ({ exitCode: 1, stdout: '' }));

    await expect(ensureImage(path, fs, built, 'docker', '1.2.3', progress, definition)).resolves.toBe(
      'po-sandbox:1.2.3',
    );
    expect(built.run).toHaveBeenCalledWith('docker', expect.arrayContaining(['build', '-t', 'po-sandbox:1.2.3']));
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('building po-sandbox:1.2.3'));

    const failed = runner(() => undefined, 2);
    await expect(ensureImage(path, fs, failed, 'docker', '1.2.3', undefined, definition)).rejects.toThrow(
      'exit code 2',
    );
  });

  it('supports definitions without extra files', async () => {
    const engine = runner(() => undefined);
    await expect(
      ensureImage(path, fs, engine, 'docker', '1.2.3', undefined, {
        tag: 'po-sandbox:minimal',
        dockerfile: 'FROM scratch',
      }),
    ).resolves.toBe('po-sandbox:minimal');
    expect(engine.run).toHaveBeenCalledWith('docker', expect.arrayContaining(['build', '-t', 'po-sandbox:minimal']));
  });

  it('surfaces temp dir and context write failures before building', async () => {
    const engine = runner(() => undefined);
    const tempDirError = new Error('no temp dir');
    const dockerfileError = new Error('dockerfile write failed');
    const extraFileError = new Error('extra file write failed');

    const failTempDir = {
      createTempDir: vi.fn(async () => ({ ok: false, error: tempDirError })),
    } as unknown as FileSystem;
    await expect(ensureImage(path, failTempDir, engine, 'docker', '1.2.3', undefined, definition)).rejects.toBe(
      tempDirError,
    );

    const remove = vi.fn(async () => ({ ok: true, value: undefined }));
    const failDockerfile = {
      createTempDir: vi.fn(async () => ({ ok: true, value: '/tmp/po-build' })),
      writeFile: vi.fn(async () => ({ ok: false, error: dockerfileError })),
      remove,
    } as unknown as FileSystem;
    await expect(ensureImage(path, failDockerfile, engine, 'docker', '1.2.3', undefined, definition)).rejects.toBe(
      dockerfileError,
    );
    expect(remove).toHaveBeenCalledTimes(1);

    const failExtraFile = {
      createTempDir: vi.fn(async () => ({ ok: true, value: '/tmp/po-build' })),
      writeFile: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, value: undefined })
        .mockResolvedValueOnce({ ok: false, error: extraFileError }),
      remove,
    } as unknown as FileSystem;
    await expect(ensureImage(path, failExtraFile, engine, 'docker', '1.2.3', undefined, definition)).rejects.toBe(
      extraFileError,
    );
    expect(remove).toHaveBeenCalledTimes(2);
    expect(engine.run).not.toHaveBeenCalled();
  });
});
