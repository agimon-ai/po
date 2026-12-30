import { PoSessionPromptReceiptContract, type ProtocolClient } from '@agimon-ai/po-core/sessionProtocol';
import { bindComposerSubmitActor, onBeforeComposerSubmit } from '@agimon-ai/po-web-dashboard/core';
import { expect, it, vi } from 'vitest';

import { collaborationClients, startSessionRuntime, submitNativePrompt } from '../src/services/sessionRuntime';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
}));
// Keep the real dashboard command, receipt and composer observer paths.
vi.mock('@agimon-ai/po-web-dashboard/core', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-dashboard/core')>()),
  bindThreadReader: () => vi.fn(),
  bindSettingClient: () => vi.fn(),
  bindSessionDelivery: () => vi.fn(),
  bindRailSummary: () => vi.fn(),
  refreshSessionFacts: vi.fn(),
  createPagedTranscript: () => ({ initialize: vi.fn(), dispose: vi.fn() }),
}));

const host = '11111111-1111-1111-1111-111111111111';
const sessionId = host + '/s';

it.each(['ack', 'accepted', 'not_seen', 'revoked', 'replaced', 'reconnected', 'unknown', 'queue', 'steer', 'command'])(
  'checks native prompt admission without resending (%s)',
  async (scenario) => {
    const cancel = vi.fn();
    const capture = vi.fn(() => cancel);
    const stopListening = onBeforeComposerSubmit(capture);
    const unbind = scenario === 'unknown' ? undefined : bindComposerSubmitActor(sessionId, 'actor');
    let current = true;
    const prompt = vi.fn(async (_request: { requestId: string }) => {
      if (scenario === 'ack') return;
      if (scenario === 'reconnected') {
        collaborationClients.setState((state) => ({ ...state, [sessionId]: { ...state[sessionId]! } }));
      }
      if (scenario === 'revoked') current = false;
      if (scenario === 'replaced') bindComposerSubmitActor(sessionId, 'other')();
      throw new Error('Delivery uncertain: acknowledgement lost');
    });
    const lookupReceipt = vi.fn(async ({ clientRequestId }: { clientRequestId: string }) =>
      scenario === 'not_seen'
        ? { status: 'not_seen' }
        : { status: 'admitted', intent: 'ordinary_prompt', receiptId: 'r', clientRequestId },
    );
    const release = vi.fn();
    const steer = vi.fn();
    const enqueueAutomatic = vi.fn(async () => ({ id: 'queued' }));
    const get = vi.fn(async () => ({ lookupReceipt, steer, release }));
    const ref = {
      prompt,
      enqueueAutomatic,
      ready: Promise.resolve(),
      onStatus: () => vi.fn(),
      release: vi.fn(),
      alive: { subscribe: () => vi.fn() },
      state: { subscribe: () => vi.fn() },
    };
    const runtime = startSessionRuntime(
      {
        connected: true,
        hold: () => ref,
        get,
        connect: vi.fn(),
        dispose: vi.fn(),
        onConnectionStateChange: () => vi.fn(),
      } as unknown as ProtocolClient,
      vi.fn(),
      host,
    );
    try {
      runtime.focus(sessionId);
      await vi.waitFor(() => expect(collaborationClients.state[sessionId]).toBeDefined());
      const pending = submitNativePrompt(
        scenario === 'command' ? '/custom' : 'hello',
        [],
        sessionId,
        scenario !== 'queue',
        () => current,
        scenario === 'steer' ? 'displayed' : undefined,
      );
      if (['unknown', 'queue', 'command'].includes(scenario)) expect(capture).not.toHaveBeenCalled();
      else expect(capture).toHaveBeenCalledOnce();
      const admitted = await pending;
      if (scenario === 'queue' || scenario === 'steer') {
        expect(admitted).toBe(true);
        expect(prompt).not.toHaveBeenCalled();
        expect(enqueueAutomatic).toHaveBeenCalledTimes(scenario === 'queue' ? 1 : 0);
        if (scenario === 'steer')
          expect(steer).toHaveBeenCalledWith(
            expect.objectContaining({
              text: 'hello',
              targetOperationId: 'displayed',
              requestId: expect.any(String),
            }),
          );
        return;
      }
      expect(prompt).toHaveBeenCalledOnce();
      if (scenario === 'unknown' || scenario === 'ack') expect(admitted).toBe(true);
      if (scenario === 'ack' || scenario === 'command') expect(get).not.toHaveBeenCalled();
      if (scenario === 'accepted' || scenario === 'not_seen') {
        const { requestId } = prompt.mock.calls[0]![0];
        expect(capture).toHaveBeenCalledWith({
          actorId: 'actor',
          sessionId,
          clientRequestId: requestId,
          submissionKind: 'ordinary_submit',
        });
        expect(get).toHaveBeenCalledWith(PoSessionPromptReceiptContract, { sessionId: 's' });
        expect(lookupReceipt).toHaveBeenCalledOnce();
        expect(lookupReceipt.mock.calls[0]![0]).toEqual({ clientRequestId: requestId });
        expect(release).toHaveBeenCalledOnce();
        expect(admitted).toBe(scenario !== 'not_seen');
      }
      expect(cancel).toHaveBeenCalledTimes(scenario === 'accepted' || scenario === 'ack' ? 1 : 0);
    } finally {
      runtime.stop();
      if (scenario === 'reconnected') collaborationClients.setState(() => ({}));
      stopListening();
      unbind?.();
    }
  },
);
