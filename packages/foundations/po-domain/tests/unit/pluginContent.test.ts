import { gzipSync } from 'node:zlib';

import { archiveIntegrity, verifiedArchiveFiles } from '@agimon-ai/po-core/verifiedArchive';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { makeWorkspaceEngine } from '../../src/services/workspaceEngine';
import { packageTar } from '../fixtures/archiveBytes';

vi.mock('@agimon-ai/po-core/verifiedArchive', { spy: true });

it('reuses only parsed metadata across siblings and retries changed or broken manifests', async () => {
  const { content } = Effect.runSync(makeWorkspaceEngine);
  const text = '{"name":"example","hooks":"private"}';
  const parse = vi.spyOn(JSON, 'parse');
  try {
    const first = await content.metadata(text, true);
    Object.assign(first.manifest, { name: 'changed' });
    expect((await content.metadata(text, true)).manifest).toEqual({ name: 'example' });
    expect(parse.mock.calls.filter(([source]) => source === text)).toHaveLength(1);
    await expect(content.metadata('{', true)).rejects.toThrow();
    expect((await content.metadata('{"name":"new"}', true)).manifest.name).toBe('new');
  } finally {
    parse.mockRestore();
  }
});

it('shares verified expansion but not mutable bytes, failures, or workspace lifetimes', async () => {
  const { content } = Effect.runSync(makeWorkspaceEngine);
  const bytes = gzipSync(packageTar({ 'package.json': '{}' }));
  const pin = await archiveIntegrity(bytes);
  const verify = vi.mocked(verifiedArchiveFiles).mockClear().mockRejectedValueOnce(new Error('retry'));
  await expect(content.archive(bytes, pin)).rejects.toThrow('retry');
  const read = () => content.archive(bytes, pin);
  const [first, second] = await Promise.all([read(), read()]);
  first.get('package.json')!.fill(0);
  expect((await read()).get('package.json')).toEqual(second.get('package.json'));
  expect(second.get('package.json')![0]).toBe(123);
  expect(verify).toHaveBeenCalledTimes(2);
  await expect(content.archive(new Uint8Array(1), pin)).rejects.toThrow('integrity');
  await Effect.runSync(makeWorkspaceEngine).content.archive(bytes, pin);
  expect(verify).toHaveBeenCalledTimes(3);
});
