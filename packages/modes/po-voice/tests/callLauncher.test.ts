import { AsyncLocalStorage } from 'node:async_hooks';

import { expect, it, vi } from 'vitest';

import { createCallLauncher } from '../src/services/callLauncher';

const requests = new AsyncLocalStorage<string>();

it('starts a call outside the request that asked for it, and keeps it there', async () => {
  const launch = createCallLauncher(new AbortController().signal);
  const seen: Array<string | undefined> = [];
  requests.run('request', () =>
    launch(() => {
      seen.push(requests.getStore());
      setTimeout(() => seen.push(requests.getStore()), 0);
    }),
  );
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  requests.run('second', () => launch(() => seen.push(requests.getStore())));
  await vi.waitFor(() => expect(seen).toEqual([undefined, undefined, undefined]));
});

it('still runs work after its owner retires, so a call can fail and clean up', () => {
  const lifetime = new AbortController();
  const launch = createCallLauncher(lifetime.signal);
  lifetime.abort();
  const work = vi.fn();
  launch(work);
  expect(work).toHaveBeenCalledOnce();
});
