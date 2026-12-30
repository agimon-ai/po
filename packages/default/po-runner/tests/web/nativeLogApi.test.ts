import { expect, it, vi } from 'vitest';

import { fetchRunnerLog } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/logApi.native';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../generated/client.native', () => ({ api: { session: () => ({ log }) } }));

it('classifies a native log read by status, with no English matching', async () => {
  log.mockResolvedValueOnce({ ok: false, status: 0, error: '' });
  await expect(fetchRunnerLog('s', 'r')).resolves.toMatchObject({ kind: 'offline' });

  const aborted = new AbortController();
  aborted.abort();
  log.mockResolvedValueOnce({ ok: false, status: 0, error: '' });
  await expect(fetchRunnerLog('s', 'r', {}, aborted.signal)).resolves.toEqual({ error: '', kind: 'offline' });

  log.mockResolvedValueOnce({ ok: false, status: 404, error: 'not found' });
  await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'not found', kind: 'missing' });

  log.mockResolvedValueOnce({ ok: false, status: 503, error: '' });
  await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'The hub answered 503.', kind: 'error' });

  log.mockResolvedValueOnce({ ok: true, status: 200, data: { nope: true } });
  await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'The hub answered 200.', kind: 'error' });
});

it('carries the route code with the sentence, so the reader can word it', async () => {
  log.mockResolvedValueOnce({ ok: false, status: 404, error: 'gone', data: { error: 'gone', code: 'not_found' } });
  await expect(fetchRunnerLog('s', 'r')).resolves.toEqual({ error: 'gone', kind: 'missing', code: 'not_found' });
});
