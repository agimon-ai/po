import { invokeServerMethod } from '@agimon-ai/po-web-dashboard';
import { expect, it, vi } from 'vitest';

import { requestCampSpeech } from '../../src/extensions/(frontend)/template/_scene/campSpeech';

vi.mock('@agimon-ai/po-web-dashboard', () => ({ invokeServerMethod: vi.fn() }));

it('requests only a phrase index from the selected session and returns WAV audio', async () => {
  vi.mocked(invokeServerMethod).mockResolvedValueOnce({ wav: btoa('RIFF') });
  const result = await requestCampSpeech('host:session', 3, new AbortController().signal);
  expect(invokeServerMethod).toHaveBeenCalledWith({
    mount: { scope: 'session', sessionId: 'host:session' },
    service: 'voice',
    method: 'greeting',
    input: { phrase: 3 },
  });
  expect(result?.type).toBe('audio/wav');
  expect(result?.size).toBe(4);
});

it('skips aborted selections and drops pending speech immediately on abort', async () => {
  const rpc = vi.mocked(invokeServerMethod).mockClear();
  const controller = new AbortController();
  let finish!: (value: unknown) => void;
  rpc.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = requestCampSpeech('session', 2, controller.signal);
  controller.abort();
  expect(await pending).toBeNull();
  finish({ wav: btoa('late') });
  expect(await requestCampSpeech('session', 3, controller.signal)).toBeNull();
  expect(rpc).toHaveBeenCalledTimes(1);
});

it('stays silent for absent Voice and oversized responses', async () => {
  const signal = new AbortController().signal;
  vi.mocked(invokeServerMethod)
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ wav: 'A'.repeat(256_004) });
  expect(await requestCampSpeech('session', 1, signal)).toBeNull();
  expect(await requestCampSpeech('session', 1, signal)).toBeNull();
});

it('requests only a fixed work cue, never arbitrary activity text', async () => {
  const rpc = vi
    .mocked(invokeServerMethod)
    .mockClear()
    .mockResolvedValueOnce({ wav: btoa('RIFF') });
  const signal = new AbortController().signal;
  expect((await requestCampSpeech('session', 'working', signal))?.type).toBe('audio/wav');
  expect(rpc).toHaveBeenCalledWith({
    mount: { scope: 'session', sessionId: 'session' },
    service: 'voice',
    method: 'workCue',
    input: { cue: 'working' },
  });
  expect(await requestCampSpeech('session', 'private text' as 'working', signal)).toBeNull();
  expect(rpc).toHaveBeenCalledOnce();
});
