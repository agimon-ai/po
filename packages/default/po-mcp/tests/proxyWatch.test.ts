import { posix } from 'node:path';

import { FileError } from '@agimon-ai/po-contract/env';
import type { PoFileWatchService } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { createProxyWatch } from '../src/extensions/(backend)/_lib/proxyWatch';

function fixture() {
  const release = vi.fn(async () => {});
  const watch = vi.fn<PoFileWatchService['watch']>().mockResolvedValue({
    ok: true,
    value: { mode: 'native', release, stop: release, [Symbol.asyncDispose]: release },
  });
  const controller = new AbortController();
  const proxyWatch = createProxyWatch(() => ({ watch, releaseAll: vi.fn() }), posix);
  const iterator = proxyWatch('/skills', { recursive: true, signal: controller.signal })[Symbol.asyncIterator]();
  const next = iterator.next();
  const [targets, notify, context] = watch.mock.calls[0]!;
  expect(targets).toEqual([{ path: '/skills', recursive: true }]);
  return { controller, next, notify, iterator, release, context };
}

it('maps paths and overflow, and releases before propagating failure', async () => {
  const { next, notify, iterator, release } = fixture();
  notify({ kind: 'paths', paths: ['/skills/a/SKILL.md'] });
  notify({ kind: 'overflow' });
  const error = new FileError({ code: 'invalid', message: 'failed' });
  notify({ kind: 'failed', error });
  expect((await next).value.filename).toBe('a/SKILL.md');
  expect((await iterator.next()).value).toEqual({ eventType: 'rename', filename: null });
  await expect(iterator.next()).rejects.toBe(error);
  expect(release).toHaveBeenCalledOnce();
});

it.each(['abort', 'return'])('drains pending reads and awaits release on %s', async (action) => {
  const { next, iterator, controller, release, context } = fixture();
  let finish!: () => void;
  release.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const ended = vi.fn();
  const read = next.then(ended);
  const closing = action === 'abort' ? controller.abort() : iterator.return?.();
  expect(context.abortSignal?.aborted).toBe(true);
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(ended).not.toHaveBeenCalled();
  finish();
  await Promise.all([read, closing]);
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({ done: true }));
});
