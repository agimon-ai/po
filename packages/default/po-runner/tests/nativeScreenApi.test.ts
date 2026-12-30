import { describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ screenRead: vi.fn(), input: vi.fn() }));
vi.mock('../generated/client.native', () => ({ api: { session: () => calls } }));

import {
  readRunnerScreen,
  sendRunnerInput,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/screenApi.native';

describe('native terminal API adapter', () => {
  it('passes generation and offset intact and preserves replacement/reset bytes', async () => {
    const data = {
      chunk: 'G1sySg==',
      offset: 4,
      reset: true,
      generation: 'new-file',
      exists: true,
      hasMore: false,
      ended: false,
    };
    calls.screenRead.mockResolvedValue({ ok: true, data });
    const signal = new AbortController().signal;
    expect(await readRunnerScreen('session', 'run', 20, 'old-file', signal)).toEqual(data);
    expect(calls.screenRead).toHaveBeenCalledWith({
      params: { runId: 'run' },
      query: { from: 20, generation: 'old-file' },
      signal,
    });
  });
  it('sends exact keystrokes and reports input rejection rather than succeeding silently', async () => {
    calls.input.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'Runner ended' });
    await sendRunnerInput('session', 'run', '\u0003');
    expect(calls.input).toHaveBeenCalledWith({ params: { runId: 'run' }, body: { text: '\u0003' } });
    await expect(sendRunnerInput('session', 'run', 'exit\n')).rejects.toThrow('Runner ended');
  });
});
