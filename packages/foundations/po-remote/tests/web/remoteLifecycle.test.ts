import { setHubRevisions } from '@agimon-ai/po-core/web';
import { afterEach, expect, it, vi } from 'vitest';

const { refresh, refreshRelay, stopStale, state } = vi.hoisted(() => ({
  refresh: vi.fn(async () => {}),
  refreshRelay: vi.fn(async () => {}),
  stopStale: vi.fn(),
  state: { independent: false, step: 'closed' },
}));
vi.mock('../../src/extensions/(frontend)/_lib/remoteAccessStore', () => ({
  refreshRemoteState: refresh,
  refreshRelaySetup: refreshRelay,
  remoteAccessStore: { state },
  watchStaleRefresh: () => stopStale,
}));

import start from '../../src/extensions/(frontend)/lifecycle/start.web';

afterEach(() => {
  setHubRevisions('remote-lifecycle-test', {});
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('reads remote state initially and on pushed revisions, never on a timer, and unsubscribes', () => {
  vi.useFakeTimers();
  const runtime = {} as Parameters<typeof start>[0];
  const stop = start(runtime);
  expect(refresh).toHaveBeenCalledOnce();
  expect(refreshRelay).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(60_000);
  expect(refresh).toHaveBeenCalledOnce();
  expect(refreshRelay).toHaveBeenCalledOnce();
  setHubRevisions('remote-lifecycle-test', { 'host:remote': 1 });
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(refreshRelay).toHaveBeenCalledTimes(2);
  setHubRevisions('remote-lifecycle-test', { 'host:remote': 1, 'host:other': 1 });
  expect(refresh).toHaveBeenCalledTimes(2);
  // A fresh socket snapshot on reconnect also moves the revision.
  setHubRevisions('remote-lifecycle-test', {});
  expect(refresh).toHaveBeenCalledTimes(3);
  if (typeof stop === 'function') stop();
  expect(stopStale).toHaveBeenCalledOnce();
  setHubRevisions('remote-lifecycle-test', { 'host:remote': 2 });
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(refreshRelay).toHaveBeenCalledTimes(3);
});

it('reads relay state on a revision bump while the dialog is open, even outside independent mode', () => {
  const stop = start({} as Parameters<typeof start>[0]);
  state.step = 'options';
  setHubRevisions('remote-lifecycle-test', { 'host:remote': 5 });
  expect(refreshRelay).toHaveBeenLastCalledWith(true);
  state.step = 'closed';
  if (typeof stop === 'function') stop();
});
