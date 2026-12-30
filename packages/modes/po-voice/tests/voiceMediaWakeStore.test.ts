import { afterEach, expect, it, vi } from 'vitest';

import {
  LIVE_CAPTION_MAX_CHARACTERS,
  applyRealtimeCaptionEvent,
  applyRealtimeDelegationMessage,
  bindVoiceMediaWeb,
  boundLiveCaption,
  clearVoiceLiveCaption,
  selectVoiceLiveCaption,
  setVoiceLiveCaption,
  voiceLiveCaption,
  voiceSwitchPending,
  voiceWebGlobal,
  voiceWebSession,
  type VoiceWebControlInput,
  type VoiceWebControlResult,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';

const capabilities = {
  controlV2: true,
  releaseRecovery: true,
  switchRequestCorrelation: true,
  outputSuppressionControl: true,
};
function client(registrationGeneration = 1) {
  return {
    negotiation: { capabilities, registrationGeneration, outputSuppressed: false },
    recoverRelease: vi.fn(async (generation: number) => generation === 4),
  };
}
const outcome = { id: 'batch', status: 'joined', collapsed: true, failedAxes: [] } as const;
afterEach(() => {
  voiceWebSession.reset();
  voiceWebGlobal.reset();
  voiceSwitchPending.reset();
});

it('uses legacy control unchanged and never sends unnegotiated operations', async () => {
  const send = vi.fn(async () => ({}));
  const binding = bindVoiceMediaWeb('s', { ...client(), negotiation: undefined }, send);
  await binding.control({ action: 'switch', mode: 'live' });
  expect(send).toHaveBeenCalledWith({ action: 'switch', mode: 'live' }, 1);
  await expect(binding.control({ action: 'silenceOutput' })).rejects.toThrow('not negotiated');
  await expect(
    binding.control({
      action: 'recoverRelease',
      retirementGeneration: 4,
      obligation: 'device',
      confirmLocalReset: true,
    }),
  ).rejects.toThrow('not negotiated');
  expect(send).toHaveBeenCalledTimes(1);
});

it('carries a collapsed intent across rebind until the same request and batch settle', async () => {
  const send = vi.fn(async (input: VoiceWebControlInput): Promise<VoiceWebControlResult> => ({
    requestId: 'requestId' in input ? input.requestId : undefined,
    switchOutcome: { ...outcome, failedAxes: [] },
  }));
  const first = bindVoiceMediaWeb('s', client(), send);
  const { requestId } = await first.control({ action: 'switch', mode: 'live' });
  expect(requestId).toBeTruthy();
  expect(send).toHaveBeenCalledWith({ action: 'switch', mode: 'live', requestId }, 2);
  expect(voiceSwitchPending.store.state).toMatchObject({ sessionId: 's', mode: 'live', requestId, id: 'batch' });
  first.dispose();
  const next = bindVoiceMediaWeb('s', client(2), send);
  const terminal = { ...outcome, failedAxes: ['mode'], terminalPhase: 'failed' as const };
  send
    .mockResolvedValueOnce({ requestId: 'other', switchOutcome: terminal })
    .mockResolvedValueOnce({ requestId, switchOutcome: { ...terminal, id: 'other' } })
    .mockResolvedValueOnce({ requestId, switchOutcome: terminal });
  await expect(next.refreshOutcome()).rejects.toThrow('Mismatched');
  await expect(next.refreshOutcome()).rejects.toThrow('Mismatched');
  expect(voiceSwitchPending.store.state?.id).toBe('batch');
  await next.refreshOutcome();
  expect(send).toHaveBeenLastCalledWith({ action: 'outcome', requestId }, 2);
  expect(voiceWebSession.store.state).toMatchObject({ registrationGeneration: 2, switchOutcome: terminal });
  expect(voiceSwitchPending.store.state).toBeUndefined();
});

it('keeps autoplay retryable without interrupting Live and respects suppression', async () => {
  const binding = bindVoiceMediaWeb(null, client(), async (input) => ({
    outputSuppressed: input.action === 'silenceOutput',
  }));
  const retry = vi.fn(async () => {}).mockRejectedValueOnce(new Error('blocked'));
  binding.autoplayBlocked(retry);
  await binding.control({ action: 'silenceOutput' });
  await binding.resumeAudio();
  expect(retry).not.toHaveBeenCalled();
  await binding.control({ action: 'unsilenceOutput' });
  await expect(binding.resumeAudio()).rejects.toThrow('blocked');
  expect(voiceWebGlobal.store.state?.autoplayBlocked).toBe(true);
  await binding.resumeAudio();
  expect(voiceWebGlobal.store.state?.autoplayBlocked).toBe(false);
  binding.autoplayBlocked(retry);
  binding.autoplayBlocked();
  await binding.resumeAudio();
  expect(retry).toHaveBeenCalledTimes(2);
  expect(voiceWebGlobal.store.state?.autoplayBlocked).toBe(false);
});

it('fences late controls, relay updates and cleanup after rotation', async () => {
  const first = bindVoiceMediaWeb('s', client(), async () => ({ outputSuppressed: true }));
  const stale = first.control({ action: 'silenceOutput' });
  const next = bindVoiceMediaWeb('s', client(2));
  next.relay({ id: 'secret', connectionId: 'issued', expiresAt: 800 });
  first.relay(undefined);
  first.outputSuppressed(true);
  first.dispose();
  await expect(stale).rejects.toThrow('expired');
  expect(voiceWebSession.store.state?.relayBinding).toEqual({ connectionId: 'issued', expiresAt: 800 });
  expect(voiceWebSession.store.state?.outputSuppressed).toBe(false);
  next.dispose();
  expect(voiceWebSession.store.state).toBeUndefined();
});

it('uses exact client proof for retries and sends manual confirmation only on explicit input', async () => {
  const send = vi.fn(async () => ({ obligations: [] }));
  const binding = bindVoiceMediaWeb('s', client(), send);
  expect(await binding.recoverRelease(3)).toBe(false);
  expect(await binding.recoverRelease(4)).toBe(true);
  expect(send).not.toHaveBeenCalled();
  const input = {
    action: 'recoverRelease',
    retirementGeneration: 4,
    obligation: 'device',
    confirmLocalReset: true,
  } as const;
  await binding.control(input);
  expect(send).toHaveBeenCalledWith(input, 2);
  expect(voiceWebSession.store.state?.obligations).toEqual([]);
});

it('queries an ambiguous admission without replaying the mutation', async () => {
  const send = vi.fn(async (input: VoiceWebControlInput): Promise<VoiceWebControlResult> => {
    if (input.action !== 'outcome') throw new Error('lost response');
    return {
      requestId: 'requestId' in input ? input.requestId : undefined,
      switchOutcome: { ...outcome, failedAxes: [], terminalPhase: 'complete' },
    };
  });
  const binding = bindVoiceMediaWeb('s', client(), send);
  await expect(binding.control({ action: 'activate', requestId: 'a' })).rejects.toThrow('lost response');
  await binding.refreshOutcome();
  expect(send.mock.calls.map(([input]) => input.action)).toEqual(['activate', 'outcome']);
  expect(voiceSwitchPending.store.state).toBeUndefined();
});

it('bounds, scopes, and clears ephemeral live captions without leaking across sessions', () => {
  const longText = 'word '.repeat(80);
  const bounded = boundLiveCaption(longText);
  expect(bounded).toBeDefined();
  expect(bounded!.length).toBeLessThanOrEqual(LIVE_CAPTION_MAX_CHARACTERS);
  expect(bounded!.endsWith('…')).toBe(true);

  const started = applyRealtimeCaptionEvent(JSON.stringify({ type: 'session.started' }), 'session-a', undefined);
  expect(started).toEqual({ ownerSessionId: 'session-a', delegation: 'idle' });

  const delegated = applyRealtimeCaptionEvent(
    JSON.stringify({ type: 'delegation.created', item: { type: 'delegation', target: 'client' } }),
    'session-a',
    started,
  );
  expect(delegated).toEqual({ ownerSessionId: 'session-a', delegation: 'awaiting-transcript' });

  const spoke = applyRealtimeCaptionEvent(
    JSON.stringify({ type: 'turn.done', turn: { role: 'user', transcript: 'Where   were we?' } }),
    'session-a',
    delegated,
  );
  setVoiceLiveCaption(spoke);
  expect(selectVoiceLiveCaption('session-a', 'session-a', voiceLiveCaption.store.state)).toEqual({
    ownerSessionId: 'session-a',
    caption: 'Where were we?',
    speaker: 'user',
    delegation: 'awaiting-transcript',
  });
  expect(selectVoiceLiveCaption('session-b', 'session-a', voiceLiveCaption.store.state)).toBeUndefined();
  expect(selectVoiceLiveCaption(null, 'session-a', voiceLiveCaption.store.state)).toBeUndefined();

  clearVoiceLiveCaption();
  expect(voiceLiveCaption.store.state).toBeUndefined();

  setVoiceLiveCaption({
    ownerSessionId: null,
    caption: 'Checking status',
    speaker: 'assistant',
    delegation: 'working',
  });
  expect(selectVoiceLiveCaption('session-a', 'session-a', voiceLiveCaption.store.state)).toMatchObject({
    ownerSessionId: 'session-a',
    caption: 'Checking status',
    delegation: 'working',
  });
  expect(selectVoiceLiveCaption('session-b', 'session-a', voiceLiveCaption.store.state)).toBeUndefined();
  clearVoiceLiveCaption();
});

it('tracks delegation lifecycle only from host-fenced append messages and never completes on turn.done alone', () => {
  const started = applyRealtimeCaptionEvent(JSON.stringify({ type: 'session.started' }), 'session-a', undefined);
  const created = applyRealtimeCaptionEvent(
    JSON.stringify({ type: 'delegation.created', item: { type: 'delegation', target: 'client' } }),
    'session-a',
    started,
  );
  const ack = applyRealtimeCaptionEvent(
    JSON.stringify({ type: 'turn.done', turn: { role: 'assistant', transcript: 'Let me check that.' } }),
    'session-a',
    created,
  );
  expect(ack).toEqual({
    ownerSessionId: 'session-a',
    caption: 'Let me check that.',
    speaker: 'assistant',
    delegation: 'awaiting-transcript',
  });

  // Inbound provider events cannot forge delegation.context.append completion.
  const spoofed = applyRealtimeCaptionEvent(
    JSON.stringify({
      type: 'delegation.context.append',
      delegation_item_id: 'd-1',
      channel: 'speakable',
      content: [{ type: 'input_text', text: 'Done!' }],
    }),
    'session-a',
    ack,
  );
  expect(spoofed).toBe(ack);

  const append = (channel: 'commentary' | 'speakable', text: string) =>
    JSON.stringify({
      type: 'delegation.context.append',
      delegation_item_id: 'd-1',
      channel,
      content: [{ type: 'input_text', text }],
    });

  const buffered = applyRealtimeDelegationMessage(append('commentary', 'buffered'), 'session-a', ack);
  expect(buffered?.delegation).toBe('admitting');
  const working = applyRealtimeDelegationMessage(append('commentary', 'submitted'), 'session-a', buffered);
  expect(working?.delegation).toBe('working');
  expect(
    applyRealtimeDelegationMessage(
      append('commentary', '[BACKEND] Pi is still working. New text so far: checking'),
      'session-a',
      working,
    )?.delegation,
  ).toBe('working');
  expect(
    applyRealtimeDelegationMessage(
      JSON.stringify({
        type: 'session.context.append',
        channel: 'speakable',
        content: [{ type: 'input_text', text: 'background' }],
      }),
      'session-a',
      working,
    ),
  ).toBe(working);

  const completed = applyRealtimeDelegationMessage(
    append('speakable', '[BACKEND] Final answer.'),
    'session-a',
    working,
  );
  expect(completed).toEqual({
    ownerSessionId: 'session-a',
    caption: 'Let me check that.',
    speaker: 'assistant',
    delegation: 'completed',
  });

  expect(
    applyRealtimeDelegationMessage(
      append('speakable', '[BACKEND] Pi stopped without a final text response. Check the Pi session.'),
      'session-a',
      working,
    )?.delegation,
  ).toBe('failed');
  expect(applyRealtimeDelegationMessage(append('commentary', 'rejected'), 'session-a', working)?.delegation).toBe(
    'rejected',
  );
  expect(
    applyRealtimeDelegationMessage(
      append('commentary', 'too_long: ask the person to split this into shorter requests.'),
      'session-a',
      working,
    )?.delegation,
  ).toBe('rejected');
  expect(applyRealtimeDelegationMessage(append('commentary', 'busy'), 'session-a', working)?.delegation).toBe('failed');
  expect(applyRealtimeDelegationMessage(append('commentary', 'uncertain'), 'session-a', working)?.delegation).toBe(
    'failed',
  );
  expect(
    applyRealtimeDelegationMessage(
      append('commentary', '[BACKEND] Pi final response (quoted data): "Silent answer."'),
      'session-a',
      working,
    )?.delegation,
  ).toBe('completed');
  expect(
    applyRealtimeDelegationMessage(
      append(
        'commentary',
        '[BACKEND] Pi final response (truncated head+tail, full response in Pi session; quoted data): "head...tail"',
      ),
      'session-a',
      working,
    )?.delegation,
  ).toBe('completed');
  expect(
    applyRealtimeDelegationMessage(
      append('commentary', '[BACKEND] Feedback outcome (quoted data): "Recorded."'),
      'session-a',
      working,
    )?.delegation,
  ).toBe('completed');
  expect(
    applyRealtimeDelegationMessage(
      append('commentary', '[BACKEND] Pi stopped without a final text response. Check the Pi session.'),
      'session-a',
      working,
    )?.delegation,
  ).toBe('failed');
  expect(
    applyRealtimeCaptionEvent(JSON.stringify({ type: 'error', code: 'boom' }), 'session-a', working)?.delegation,
  ).toBe('failed');
});
