import { join, resolve } from 'node:path';

import { expect, it, vi } from 'vitest';
import { createTestHarness, experimental_readRawConfig } from 'wrangler';

import { TransferAdapter } from '../src/composition/transferAdapter';
import { fileFixture } from './support/fileFixture';

it('streams routed VFS moves exclusively, recovers by opId and preserves identical recreations', async () => {
  const fixtureRoot = join(import.meta.dirname, 'computer');
  const packageRoot = resolve(import.meta.dirname, '..');
  const { env: _env, ...rawConfig } = experimental_readRawConfig({
    config: join(fixtureRoot, 'transferAdapter.jsonc'),
  }).rawConfig;
  const server = createTestHarness({
    root: fixtureRoot,
    workers: [
      {
        config: {
          ...rawConfig,
          alias: {
            ...rawConfig.alias,
            'virtual:po-worker-crypto': resolve(packageRoot, 'workerCrypto.ts'),
            'virtual:po-worker-async-context': resolve(packageRoot, 'workerAsyncContext.ts'),
          },
        },
      },
    ],
  });
  try {
    await server.listen();
    const response = await server.fetch('/');
    expect(await response.text()).toBe('ok');
  } finally {
    await server.close();
  }
});

it('does not publish without a scheduled recovery or recover against a remounted authority', async () => {
  const { storage, database, files } = fileFixture();
  try {
    await files.put('/src', 'file', new Uint8Array([42]));
    const endpoint = {
      ...files.transfer,
      authority: 'first',
      publishExclusive: vi.fn().mockRejectedValue(new Error('ambiguous')),
    };
    const resolve = (key: string) => (key === '/src' ? files.transfer : endpoint);
    const unarmed = new TransferAdapter(storage, resolve, async () => {
      throw new Error('alarm failed');
    });
    await expect(unarmed.move('/src', '/dst')).rejects.toThrow('alarm failed');
    expect(endpoint.publishExclusive).not.toHaveBeenCalled();
    expect(await unarmed.recover()).toBe(false);
    const adapter = new TransferAdapter(storage, resolve);
    await expect(adapter.move('/src', '/dst')).rejects.toThrow('ambiguous');
    endpoint.authority = 'second';
    await expect(adapter.recover()).rejects.toThrow('authority');
    expect(files.get('/src')).toBeDefined();
    expect(endpoint.publishExclusive).toHaveBeenCalledTimes(1);
  } finally {
    database.close();
  }
});
