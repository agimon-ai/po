import { PoProtocolError, type SessionRef, type SessionTargetedSteerRef } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { bindComposerSubmitActor } from '../../src/web/lib/composerSubmissions';
import {
  bindSessionColorScheme,
  bindSessionCommandTelemetry,
  bindSessionProtocol,
  hasSessionProtocol,
  lookupReceipt,
  receiptRecoveryActions,
  requestSessionProtocolFrame,
  sendSessionProtocolFrame,
  type SessionCommandTelemetryEvent,
} from '../../src/web/lib/sessionProtocolCommands';
import { applySessionFrame, sessionStoreFor, submitMessageWithAck } from '../../src/web/stores/sessionStore';

const releases: (() => void)[] = [];

afterEach(() => {
  releases.splice(0).forEach((release) => release());
});

function service(overrides: Record<string, unknown>): SessionRef {
  return overrides as unknown as SessionRef;
}

describe('session protocol command lifecycle', () => {
  it.each(['unsupported', 'stale', 'lost'])('never downgrades targeted Steer: %s', async (scenario) => {
    const prompt = vi.fn();
    const steer = vi.fn(async () => {
      if (scenario === 'stale') throw new PoProtocolError({ code: 'conflict', message: 'target_ended' });
      throw new Error('lost acknowledgement');
    });
    const lookup = vi.fn(async (clientRequestId: string) => ({
      status: 'admitted' as const,
      intent: 'ordinary_prompt' as const,
      clientRequestId,
      receiptId: 'receipt',
    }));
    const before = sessionStoreFor('s1').state.entries.length;
    releases.push(
      bindSessionProtocol(
        's1',
        service({ prompt, steer: prompt }),
        (frame) => applySessionFrame('s1', frame),
        lookup,
        scenario === 'unsupported'
          ? undefined
          : async () => ({ steer, release: vi.fn() }) as unknown as SessionTargetedSteerRef,
      ),
    );
    const images = [{ type: 'image' as const, data: 'AQ==', mimeType: 'image/png' }];
    expect(await submitMessageWithAck('adjust', images, 's1', 'request', undefined, 'run-A')).toBe(scenario === 'lost');
    if (scenario !== 'unsupported')
      expect(steer).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'adjust',
          images,
          targetOperationId: 'run-A',
          requestId: 'request',
        }),
      );
    expect(prompt).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(scenario === 'lost' ? 1 : 0);
    expect(steer).toHaveBeenCalledTimes(scenario === 'unsupported' ? 0 : 1);
    if (scenario === 'stale')
      expect(sessionStoreFor('s1').state.entries.slice(before)).toMatchObject([
        {
          kind: 'notice',
          text: 'That reply ended before your message arrived. Your draft is still here. Send it again when ready.',
        },
      ]);
  });

  it('reports readiness only while a session command binding is live', () => {
    expect(hasSessionProtocol('s1')).toBe(false);
    const release = bindSessionProtocol('s1', service({}), vi.fn());
    releases.push(release);
    expect(hasSessionProtocol('s1')).toBe(true);
    release();
    expect(hasSessionProtocol('s1')).toBe(false);
    expect(() => sendSessionProtocolFrame('s1', { type: 'prompt', message: 'test' })).toThrow('not connected');
  });
  it('drops an in-flight short RPC result and skips short commands queued behind it', async () => {
    let resolveState!: (value: never) => void;
    const setName = vi.fn();
    const receive = vi.fn();
    const release = bindSessionProtocol(
      's1',
      service({
        getState: () => {
          return new Promise<never>((resolve) => {
            resolveState = resolve;
          });
        },
        setName,
      }),
      receive,
    );
    releases.push(release);

    sendSessionProtocolFrame('s1', { id: 'state', type: 'get_state' });
    sendSessionProtocolFrame('s1', { id: 'rename', type: 'set_session_name', name: 'n' });
    await Promise.resolve();
    release();
    resolveState(undefined as never);
    await Promise.resolve();
    await Promise.resolve();

    expect(setName).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
  });

  it('keeps an accepted prompt context alive when its binding is replaced', async () => {
    let resolvePrompt!: () => void;
    let promptArgs: unknown;
    const receive = vi.fn();
    const release = bindSessionProtocol(
      's1',
      service({
        prompt: (args: unknown) => {
          promptArgs = args;
          return new Promise<void>((resolve) => {
            resolvePrompt = resolve;
          });
        },
      }),
      receive,
    );
    releases.push(release);

    sendSessionProtocolFrame('s1', { id: 'prompt', type: 'prompt', message: 'run' });
    await Promise.resolve();
    release();
    // The device zone and Po's language ride along so a remote host knows the person's timezone and language.
    expect(promptArgs).toEqual({
      text: 'run',
      waitFor: 'accepted',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: 'en',
    });
    resolvePrompt();
    await Promise.resolve();
    await Promise.resolve();

    expect(receive).not.toHaveBeenCalled();
  });

  it('aborts without clearing pending input or waiting for another short RPC', async () => {
    const clearQueue = vi.fn();
    const abort = vi.fn(async () => undefined);
    const release = bindSessionProtocol(
      's1',
      service({ getState: () => new Promise(() => undefined), clearQueue, abort }),
      vi.fn(),
    );
    releases.push(release);

    sendSessionProtocolFrame('s1', { type: 'get_state' });
    sendSessionProtocolFrame('s1', { type: 'abort' });
    await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
    expect(clearQueue).not.toHaveBeenCalled();
  });

  it('omits absent optional fields from serialized command arguments', async () => {
    const steer = vi.fn(async () => undefined);
    const followUp = vi.fn(async () => undefined);
    const compact = vi.fn(async () => undefined);
    const release = bindSessionProtocol('s1', service({ steer, followUp, compact }), vi.fn());
    releases.push(release);

    sendSessionProtocolFrame('s1', { type: 'steer', message: 'guide' });
    sendSessionProtocolFrame('s1', { type: 'follow_up', message: 'next' });
    sendSessionProtocolFrame('s1', { type: 'compact' });
    await vi.waitFor(() => expect(followUp).toHaveBeenCalledOnce());

    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(steer).toHaveBeenCalledWith({ text: 'guide', timeZone, locale: 'en' });
    expect(followUp).toHaveBeenCalledWith({ text: 'next', timeZone, locale: 'en' });
    expect(compact).toHaveBeenCalledWith({});
  });

  it('sends the bound colour scheme with each message', async () => {
    const followUp = vi.fn(async () => undefined);
    bindSessionColorScheme(() => 'dark');
    releases.push(() => bindSessionColorScheme(() => undefined));
    releases.push(bindSessionProtocol('s1', service({ followUp }), vi.fn()));

    sendSessionProtocolFrame('s1', { type: 'follow_up', message: 'next' });
    await vi.waitFor(() => expect(followUp).toHaveBeenCalledOnce());

    expect(followUp).toHaveBeenCalledWith(expect.objectContaining({ text: 'next', colorScheme: 'dark' }));
  });

  it('correlates failed steer acknowledgement and keeps a replaced binding outcome uncertain', async () => {
    const receive = vi.fn();
    const steer = vi.fn(async () => {
      throw new Error('turn ended before steering');
    });
    const release = bindSessionProtocol('s1', service({ steer }), receive);
    releases.push(release);
    const failed = await requestSessionProtocolFrame('s1', { type: 'steer', message: 'keep this' });
    expect(failed).toMatchObject({ success: false, error: 'turn ended before steering' });
    expect(receive).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'response',
        command: 'steer',
        success: false,
        error: 'turn ended before steering',
      }),
    );

    const releaseWait = bindSessionProtocol('s1', service({ steer: () => new Promise(() => undefined) }), receive);
    releases.push(releaseWait);
    const unacknowledged = requestSessionProtocolFrame('s1', { type: 'steer', message: 'do not resend' });
    releaseWait();
    await expect(unacknowledged).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('uncertain'),
    });
  });

  it('interrupts and promotes without waiting for unrelated short RPC work', async () => {
    const steer = vi.fn(async () => undefined);
    const promoteQueued = vi.fn(async () => 'promoted');
    const release = bindSessionProtocol(
      's1',
      service({ getState: () => new Promise(() => undefined), steer, promoteQueued }),
      vi.fn(),
    );
    releases.push(release);
    sendSessionProtocolFrame('s1', { type: 'get_state' });
    await expect(requestSessionProtocolFrame('s1', { type: 'steer', message: 'respond now' })).resolves.toEqual({
      success: true,
      data: undefined,
    });
    await expect(requestSessionProtocolFrame('s1', { type: 'promote_queued', id: 'idle-item' })).resolves.toEqual({
      success: true,
      data: 'promoted',
    });
    expect(steer).toHaveBeenCalledOnce();
    expect(promoteQueued).toHaveBeenCalledWith({ id: 'idle-item' });
  });

  it('sends stable item and target identities in a single promote command', async () => {
    const promoteQueued = vi.fn(async () => 'promoted');
    const release = bindSessionProtocol('s1', service({ promoteQueued }), vi.fn());
    releases.push(release);
    const response = await requestSessionProtocolFrame('s1', {
      type: 'promote_queued',
      id: 'item-17',
      operationId: 'operation-8',
    });
    expect(response).toEqual({ success: true, data: 'promoted' });
    expect(promoteQueued).toHaveBeenCalledWith({ id: 'item-17', operationId: 'operation-8' });
  });
});

it('retries a server-owned settings change by identifier only', async () => {
  const extensionUiResponse = vi.fn().mockResolvedValue(undefined);
  releases.push(bindSessionProtocol('switch', service({ extensionUiResponse }), vi.fn()));
  expect(
    await requestSessionProtocolFrame('switch', {
      type: 'retry_settings_switch',
      id: 'failed',
      to: { mode: ['bogus'] },
    }),
  ).toMatchObject({ success: true });
  expect(extensionUiResponse).toHaveBeenCalledWith({ id: 'settings-switch:failed', confirmed: true });
});

describe('Fast mode commands', () => {
  it('sends explicit opt-in and opt-out to the service', async () => {
    const setFastMode = vi.fn().mockResolvedValue(undefined);
    releases.push(bindSessionProtocol('fast', service({ setFastMode }), vi.fn()));
    expect(await requestSessionProtocolFrame('fast', { type: 'set_fast_mode', enabled: true })).toMatchObject({
      success: true,
    });
    expect(await requestSessionProtocolFrame('fast', { type: 'set_fast_mode', enabled: false })).toMatchObject({
      success: true,
    });
    expect(setFastMode.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });
  it('reports rejection without claiming success', async () => {
    const setFastMode = vi.fn().mockRejectedValue(new Error('Codex only'));
    releases.push(bindSessionProtocol('fast', service({ setFastMode }), vi.fn()));
    expect(await requestSessionProtocolFrame('fast', { type: 'set_fast_mode', enabled: true })).toMatchObject({
      success: false,
      error: 'Codex only',
    });
    expect(await requestSessionProtocolFrame('fast', { type: 'set_fast_mode', enabled: 'true' })).toMatchObject({
      success: false,
      error: 'Invalid Fast mode.',
    });
    expect(setFastMode).toHaveBeenCalledTimes(1);
  });
});

describe('agent lock commands', () => {
  it('sends a validated lock change to the service', async () => {
    const setAgentLock = vi.fn().mockResolvedValue(undefined);
    releases.push(bindSessionProtocol('lock', service({ setAgentLock }), vi.fn()));
    expect(await requestSessionProtocolFrame('lock', { type: 'set_agent_lock', locked: true })).toMatchObject({
      success: true,
    });
    expect(await requestSessionProtocolFrame('lock', { type: 'set_agent_lock', locked: 'yes' })).toMatchObject({
      success: false,
      error: 'Invalid agent lock.',
    });
    expect(setAgentLock.mock.calls.map((call) => call[0])).toEqual([true]);
  });
});

describe('compact admission commands', () => {
  it('runs accepted compact detached from binding lifetime and correlates commandId telemetry', async () => {
    const events: SessionCommandTelemetryEvent[] = [];
    bindSessionCommandTelemetry((event) => events.push(event));
    try {
      let resolveCompact!: (value: { status: 'accepted'; taskId: string }) => void;
      const compact = vi.fn(
        () =>
          new Promise<{ status: 'accepted'; taskId: string }>((resolve) => {
            resolveCompact = resolve;
          }),
      );
      const release = bindSessionProtocol('compact-s1', service({ compact }), vi.fn());
      releases.push(release);

      const pending = requestSessionProtocolFrame('compact-s1', {
        type: 'compact',
        waitFor: 'accepted',
        commandId: 'compact-1',
        customInstructions: 'keep decisions',
      });
      await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
      expect(compact).toHaveBeenCalledWith({
        customInstructions: 'keep decisions',
        waitFor: 'accepted',
        commandId: 'compact-1',
      });
      resolveCompact({ status: 'accepted', taskId: 'task-42' });
      await expect(pending).resolves.toEqual({
        success: true,
        data: { status: 'accepted', taskId: 'task-42' },
      });
      expect(events).toEqual([
        { event: 'compact_submit', sessionId: 'compact-s1', commandId: 'compact-1' },
        {
          event: 'compact_ack',
          sessionId: 'compact-s1',
          commandId: 'compact-1',
          status: 'accepted',
          taskId: 'task-42',
        },
      ]);
    } finally {
      bindSessionCommandTelemetry(() => undefined);
    }
  });

  it('reports compact-specific uncertainty copy without mentioning the queue on binding release', async () => {
    const events: SessionCommandTelemetryEvent[] = [];
    bindSessionCommandTelemetry((event) => events.push(event));
    try {
      const compact = vi.fn(() => new Promise(() => undefined));
      const release = bindSessionProtocol('compact-s2', service({ compact }), vi.fn());
      releases.push(release);

      const pending = requestSessionProtocolFrame('compact-s2', {
        type: 'compact',
        waitFor: 'accepted',
        commandId: 'compact-2',
      });
      await vi.waitFor(() => expect(compact).toHaveBeenCalledOnce());
      release();
      const response = await pending;
      expect(response.success).toBe(false);
      expect(response.uncertain).toBe(true);
      expect(response.error).toContain('Compaction acceptance could not be confirmed');
      expect(response.error?.toLowerCase()).not.toContain('queue');
      expect(events).toEqual([
        { event: 'compact_submit', sessionId: 'compact-s2', commandId: 'compact-2' },
        {
          event: 'compact_binding_released',
          sessionId: 'compact-s2',
          commandId: 'compact-2',
          reason: 'binding_replaced',
        },
      ]);
    } finally {
      bindSessionCommandTelemetry(() => undefined);
    }
  });
});

describe('authoritative receipt lookup', () => {
  it.each(['paused_background', 'reconnecting', 'offline_needs_check', 'reauth_required'] as const)(
    'blocks both manual actions while %s',
    (phase) => {
      expect(receiptRecoveryActions(phase, { status: 'not_seen' })).toEqual({
        blockedReason: phase,
        canCheck: false,
        resend: 'disabled',
      });
    },
  );
  it('requires confirmation for unverified, expired and inconclusive messages', () => {
    expect(receiptRecoveryActions('connected').resend).toBe('confirm_duplicate_risk');
    expect(receiptRecoveryActions('connected', { status: 'expired' }).resend).toBe('confirm_duplicate_risk');
    expect(receiptRecoveryActions('connected', { status: 'inconclusive_timeout' }).resend).toBe(
      'confirm_duplicate_risk',
    );
    expect(receiptRecoveryActions('connected', { status: 'not_seen' }).resend).toBe('retry_same_id');
    expect(receiptRecoveryActions('connected', { status: 'auth_denied' }).blockedReason).toBe('reauth_required');
  });
  const request = { clientRequestId: 'original-key', expiresAt: 42 };
  it.each([
    { status: 'not_seen' },
    { status: 'expired' },
    { status: 'admitted', receiptId: 'r', admittedAt: 1, expiresAt: 42 },
  ] as const)('preserves $status from the delivery sidecar', async (receipt) => {
    const client = { lookupReceipt: vi.fn(async () => receipt) };
    await expect(lookupReceipt(client, request)).resolves.toEqual(receipt);
    expect(client.lookupReceipt).toHaveBeenCalledWith(request);
  });
  it('distinguishes re-auth from terminal revocation', async () => {
    const client = {
      lookupReceipt: vi
        .fn()
        .mockRejectedValueOnce(new PoProtocolError({ code: 'unauthorized', message: 'expired' }))
        .mockRejectedValueOnce(new PoProtocolError({ code: 'forbidden', message: 'revoked' })),
    };
    await expect(lookupReceipt(client, request)).resolves.toEqual({ status: 'auth_denied' });
    await expect(lookupReceipt(client, request)).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('does not infer not_seen from a dropped or unanswered lookup', async () => {
    vi.useFakeTimers();
    try {
      const client = {
        lookupReceipt: vi
          .fn()
          .mockRejectedValueOnce(new Error('lost'))
          .mockReturnValueOnce(new Promise(() => {})),
      };
      await expect(lookupReceipt(client, request)).resolves.toEqual({ status: 'inconclusive_timeout' });
      expect(vi.getTimerCount()).toBe(0);
      const pending = lookupReceipt(client, request);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toEqual({ status: 'inconclusive_timeout' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ordinary prompt admission', () => {
  const receipt = {
    status: 'admitted',
    intent: 'ordinary_prompt',
    clientRequestId: 'request',
    receiptId: 'receipt',
  } as const;
  it('notifies only for ordinary direct admission, without consulting receipts', async () => {
    const lookup = vi.fn();
    const accepted = vi.fn();
    releases.push(
      bindSessionProtocol('s1', service({ prompt: vi.fn().mockResolvedValue(undefined) }), vi.fn(), lookup),
    );
    expect(await submitMessageWithAck('/review', [], 's1', 'command', accepted)).toBe(true);
    expect(accepted).not.toHaveBeenCalled();
    expect(await submitMessageWithAck('hello', [], 's1', 'request', accepted)).toBe(true);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });
  it('recovers a dropped acknowledgement once, without repeating the prompt or steering', async () => {
    const prompt = vi.fn().mockRejectedValue(new PoProtocolError({ code: 'disconnected', message: 'lost' }));
    const steer = vi.fn();
    const lookup = vi.fn().mockResolvedValue(receipt);
    const accepted = vi.fn();
    releases.push(
      bindComposerSubmitActor('s1', 'person'),
      bindSessionProtocol('s1', service({ prompt, steer }), vi.fn(), lookup),
    );
    expect(await submitMessageWithAck('hello', [], 's1', 'request', accepted)).toBe(true);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: 'request', waitFor: 'accepted' }),
    );
    expect(steer).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledExactlyOnceWith('request');
    expect(accepted).toHaveBeenCalledExactlyOnceWith('receipt');
  });
  it.each(['rejected', 'command', 'missing', 'wrong id', 'replaced actor', 'replaced protocol', 'revoked'])(
    'does not notify on %s',
    async (scenario) => {
      const prompt = vi
        .fn()
        .mockRejectedValue(
          new PoProtocolError({ code: scenario === 'rejected' ? 'forbidden' : 'disconnected', message: 'lost' }),
        );
      const lookup = vi.fn(async () => {
        if (scenario === 'replaced actor') releases.push(bindComposerSubmitActor('s1', 'person'));
        if (scenario === 'replaced protocol') releases.push(bindSessionProtocol('s1', service({}), vi.fn()));
        if (scenario === 'revoked') throw new PoProtocolError({ code: 'forbidden', message: 'revoked' });
        if (scenario === 'missing') return { status: 'not_seen' } as const;
        return scenario === 'wrong id' ? { ...receipt, clientRequestId: 'other' } : receipt;
      });
      const accepted = vi.fn();
      releases.push(
        bindComposerSubmitActor('s1', 'person'),
        bindSessionProtocol('s1', service({ prompt }), vi.fn(), lookup),
      );
      expect(
        await submitMessageWithAck(scenario === 'command' ? '/review' : 'hello', [], 's1', 'request', accepted),
      ).toBe(false);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(['rejected', 'command'].includes(scenario) ? 0 : 1);
      expect(accepted).not.toHaveBeenCalled();
    },
  );
});
