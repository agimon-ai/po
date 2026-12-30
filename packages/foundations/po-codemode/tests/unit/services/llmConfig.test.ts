import type { PoConfigContext } from '@agimon-ai/po-config';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Path } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readPresets, readPackages } = vi.hoisted(() => ({ readPresets: vi.fn(), readPackages: vi.fn() }));
vi.mock('@agimon-ai/po-config/presets', () => ({
  readPresetsConfig: readPresets,
  readPackageConfigurations: readPackages,
}));

import { LlmConfigService } from '../../../src/services/llmConfig';

const snapshot = (root: string | undefined = '/repo') =>
  ({ harness: { root, layers: ['coding'] } }) as unknown as PoConfigContext;
const io = {
  run: Effect.runPromise,
  path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
  fs: () => ({}) as FileSystem,
  environment: { PO_HOME: '/po' },
  homeDirectory: '/home',
};

beforeEach(() => {
  readPresets.mockReset().mockResolvedValue({});
  readPackages.mockReset().mockResolvedValue([]);
});

describe('LLM config', () => {
  it('defaults without config and without a harness root', async () => {
    const config = new LlmConfigService(io);
    await expect(config.current()).resolves.toEqual({});
    config.bind(() => ({ harness: { layers: [] } }) as unknown as PoConfigContext);
    await expect(config.current()).resolves.toEqual({});
    expect(readPresets).not.toHaveBeenCalled();
  });

  it('merges selected package configurations once per snapshot with explicit host context', async () => {
    readPackages.mockResolvedValue([{ config: { llmModel: 'first/model' } }, { config: { llmModel: 'cheap/model' } }]);
    const config = new LlmConfigService(io);
    const first = snapshot();
    const unbind = config.bind(() => first);
    const [a, b] = await Promise.all([config.current(), config.current()]);
    expect(a).toEqual({ llmModel: 'cheap/model' });
    expect(b).toBe(a);
    expect(readPresets).toHaveBeenCalledTimes(1);
    expect(readPresets).toHaveBeenCalledWith(io.fs(), '/repo', expect.anything(), {
      environment: io.environment,
      path: io.path,
      homeDirectory: '/home',
    });
    expect(readPackages).toHaveBeenCalledWith(
      io.fs(),
      {},
      ['coding'],
      '@agimon-ai/po-codemode',
      expect.anything(),
      io.path,
    );
    const next = snapshot('/other');
    config.bind(() => next);
    unbind();
    await config.current();
    expect(readPresets).toHaveBeenCalledTimes(2);
  });

  it('retains invalid config errors without rereading on every call', async () => {
    readPackages.mockResolvedValue([{ config: { llmModel: 'missing-provider' } }]);
    const config = new LlmConfigService(io);
    const current = snapshot();
    config.bind(() => current);
    await expect(config.current()).rejects.toThrow('provider/modelId');
    await expect(config.current()).rejects.toThrow('provider/modelId');
    expect(readPackages).toHaveBeenCalledTimes(1);
  });

  it('recovers on replacement and isolates cached failures between sessions', async () => {
    const config = new LlmConfigService(io);
    const other = new LlmConfigService(io);
    const first = snapshot();
    let active = first;
    config.bind(() => active);
    other.bind(() => first);
    readPresets.mockRejectedValueOnce(new Error('offline'));
    await expect(config.current()).rejects.toThrow('offline');
    await expect(other.current()).resolves.toEqual({});
    active = snapshot();
    await expect(config.current()).resolves.toEqual({});
    active = first;
    await expect(config.current()).rejects.toThrow('offline');
    expect(readPresets).toHaveBeenCalledTimes(3);
  });

  it('rejects unknown config fields and missing host IO', async () => {
    readPackages.mockResolvedValue([{ config: { unexpected: true } }]);
    const config = new LlmConfigService(io);
    const current = snapshot();
    config.bind(() => current);
    await expect(config.current()).rejects.toThrow('Invalid');
    const noFs = new LlmConfigService({ ...io, fs: () => undefined });
    noFs.bind(() => current);
    await expect(noFs.current()).rejects.toThrow('filesystem and home');
  });

  it('replaces deniedImports from later entries and rejects malformed or protected ones', async () => {
    readPackages.mockResolvedValue([
      { config: { deniedImports: ['node:net'] } },
      { config: { deniedImports: ['node:dns/promises'] } },
    ]);
    const config = new LlmConfigService(io);
    const current = snapshot();
    config.bind(() => current);
    await expect(config.current()).resolves.toEqual({ deniedImports: ['node:dns/promises'] });
    readPackages.mockResolvedValue([{ config: { deniedImports: ['node:net'] } }, { config: { deniedImports: [] } }]);
    const nextSnapshot = snapshot();
    config.bind(() => nextSnapshot);
    await expect(config.current()).resolves.toEqual({ deniedImports: [] });
    const bad = [
      ['fs'],
      ['node:fs'],
      ['node:fs/promises'],
      ['node:path'],
      ['node:'],
      ['node:a b'],
      [`node:${'x'.repeat(124)}`],
      [1],
    ];
    bad.push(Array.from({ length: 201 }, () => 'node:net'));
    for (const deniedImports of bad) {
      readPackages.mockResolvedValue([{ config: { deniedImports } }]);
      const next = new LlmConfigService(io);
      const snap = snapshot();
      next.bind(() => snap);
      await expect(next.current()).rejects.toThrow('Invalid');
    }
  });
});
