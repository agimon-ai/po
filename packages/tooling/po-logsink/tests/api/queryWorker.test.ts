import { EventEmitter, once } from 'node:events';

import { expect, it, vi } from 'vitest';

import { cancelQuery, createQueryAbortBuffer } from '../../src/bin/workerHost.js';

const port = new EventEmitter();
vi.mock('../../src/bin/workerHost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/bin/workerHost.js')>()),
  getNodeWorkerThread: () => ({
    workerData: { dbPath: 'unused' },
    parentPort: Object.assign(port, { postMessage: (value: unknown) => port.emit('response', value) }),
  }),
}));
vi.mock('../../src/api/queries.js', () => ({ createLogQueryReader: () => ({ status: async () => 'ready' }) }));

it('bounds legacy requests from receipt and keeps modern cancellation strict', async () => {
  await import('../../src/api/queryWorker.js');
  const send = async (controls = {}) => {
    const response = once(port, 'response');
    port.emit('message', { id: 1, method: 'status', ...controls });
    return (await response)[0];
  };
  expect(await send()).toEqual({ id: 1, ok: true, result: 'ready' });
  vi.useFakeTimers();
  try {
    const pending = send();
    vi.advanceTimersByTime(25_000);
    expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining('timed out') });
  } finally {
    vi.useRealTimers();
  }
  const abortBuffer = createQueryAbortBuffer();
  const deadlineAt = Date.now() + 1000;
  for (const partial of [{ abortBuffer }, { deadlineAt }]) {
    expect(await send(partial)).toMatchObject({ ok: false, error: 'Invalid log query worker request.' });
  }
  cancelQuery(abortBuffer);
  expect(await send({ abortBuffer, deadlineAt })).toMatchObject({ ok: false, error: 'Log query aborted.' });
  expect(await send()).toMatchObject({ ok: true });
});
