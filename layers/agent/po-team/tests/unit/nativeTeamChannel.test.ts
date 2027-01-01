import type { PoChildSessionRuntime } from '@agimon-ai/po-core/childSession';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  NativeTeamChannelService,
  parseTeamToolParams,
  TeamToolParamsSchema,
} from '../../src/services/nativeTeamChannel';

interface FakeTool {
  execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
}

function makePi() {
  const tools = new Map<string, FakeTool>();
  const sendMessageCalls: Array<{
    message: { content: string; customType?: string; details?: Record<string, unknown> };
  }> = [];
  const pi = {
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    registerTool: (tool: FakeTool & { name: string }) => tools.set(tool.name, tool),
    sendMessage: (message: { content: string; customType?: string; details?: Record<string, unknown> }) =>
      sendMessageCalls.push({ message }),
    on: () => undefined,
    tools,
    sendMessageCalls,
  };
  return pi;
}

/** A child runtime whose followUp records the text it was given; `senders` records who the envelope says sent it. */
function childRuntime(steer: (message: string) => Promise<void>, senders: unknown[] = []): PoChildSessionRuntime {
  return {
    sessionId: 'native-child-session',
    prompt: async () => undefined,
    followUp: async (input) => {
      senders.push(typeof input === 'string' ? undefined : input.sender);
      await steer(typeof input === 'string' ? input : input.text);
    },
    steer: async () => {
      throw new Error('Unexpected steer');
    },
    abort: async () => undefined,
    dispose: async () => undefined,
  };
}

/** The rendered text of a tool result, whose content union also carries image parts. */
function textOf(result: AgentToolResult<Record<string, unknown>>): string {
  return result.content
    .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}
describe('direct in-process native Team channel', () => {
  it('rebinds fresh members after disposal, preserving IDs and UTF-8 byte limits', async () => {
    const service = new NativeTeamChannelService();
    const main = service.createRuntime(makePi() as never);
    const first = main.bindMainSession('root');
    expect(first.teamId).toBe('session-4813494d137e1631bba301d5acab6e7b');
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const input = { rootSessionId: 'root', agent: 'worker', runId: '1' };
    const stale = service.createNativeChildIntercom(input)!;
    main.dispose();
    expect(main.bindMainSession('root').token).not.toBe(first.token);
    const child = childRuntime(async () => undefined);
    expect(() => stale.bindRuntime(child)).toThrow(/no longer active/);
    expect(service.createNativeChildIntercom(input)?.bindRuntime(child)).toBeDefined();
    const send = { action: 'send', to: 'worker', message: '🌍'.repeat(16384) };
    expect((await main.execute('op', send)).details).toMatchObject({
      messageId: '84c814985bc2ab5abd360e43e255b127059cb8e6b7b9f36274aa7378cae2d155',
    });
    await expect(main.execute('big', { ...send, message: send.message + '!' })).rejects.toThrow(/64 KiB/);
    main.dispose();
  });
  it('queues marked child input by default and interrupts only for explicit urgency', async () => {
    const service = new NativeTeamChannelService();
    const main = service.createRuntime(makePi() as never);
    main.bindMainSession('root');
    const child = service.createNativeChildIntercom({ rootSessionId: 'root', agent: 'worker', runId: 'one' })!;
    const followUp = vi.fn(async () => undefined);
    const steer = vi.fn(async () => undefined);
    child.bindRuntime({ ...childRuntime(steer), followUp, steer });
    const send = { action: 'send', to: 'worker', message: 'update' };
    await main.execute('one', send);
    expect(followUp).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('update') }), {
      peerQueued: true,
    });
    await expect(main.execute('one', { ...send, urgent: true })).rejects.toThrow('Conflicting');
    await expect(main.execute('two', { ...send, urgent: 'false' })).rejects.toThrow('boolean');
    expect(steer).not.toHaveBeenCalled();
    await main.execute('two', { ...send, urgent: true });
    expect(steer).toHaveBeenCalledOnce();
    expect(followUp).toHaveBeenCalledOnce();
    main.dispose();
  });
  it('routes members and messages directly between the parent and native child', async () => {
    const service = new NativeTeamChannelService();
    const mainPi = makePi();
    const main = service.createRuntime(mainPi as never);
    const root = main.bindMainSession('direct-routing');
    const received: string[] = [];
    const senders: unknown[] = [];
    const intercom = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'worker',
      runId: 'run-direct-1',
    });
    const childTool = intercom?.bindRuntime(childRuntime(async (message) => void received.push(message), senders));

    expect(childTool).toBeDefined();
    const members = await main.execute('members-op', { action: 'members' });
    expect((members.details as { members: Array<{ agent?: string }> }).members).toEqual(
      expect.arrayContaining([expect.objectContaining({ agent: 'worker' })]),
    );

    await main.execute('send-to-child', { action: 'send', to: 'worker', message: 'review this' });
    expect(received).toEqual([expect.stringContaining('review this')]);
    // Attributed from the structured envelope: the root session is the main agent.
    expect(senders).toEqual([{ kind: 'agent', id: 'main', name: 'Main agent' }]);

    await childTool!.execute('send-to-main', { action: 'send', to: 'main', message: 'done' });
    expect(mainPi.sendMessageCalls).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          content: expect.stringContaining('done'),
          customType: 'intercom_message',
          details: expect.objectContaining({
            kind: 'send',
            from: expect.objectContaining({ agent: 'worker' }),
            message: 'done',
          }),
        }),
      }),
    ]);

    intercom?.dispose?.();
    main.dispose();
  });

  // The whole point of a generated identity is that what a peer is shown is
  // what a peer can address. If the member id and the displayed name ever
  // diverge, the model copies the label into `to:` and gets recipient_not_found.
  it('uses the generated identity as the member id and accepts it as an address', async () => {
    const service = new NativeTeamChannelService();
    const mainPi = makePi();
    const main = service.createRuntime(mainPi as never);
    const root = main.bindMainSession('identity-routing');
    const received: string[] = [];
    const intercom = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'po-reviewer',
      identity: 'alan-reviewer-1',
      runId: 'run-identity-1',
    });
    intercom?.bindRuntime(childRuntime(async (message) => void received.push(message)));

    const members = await main.execute('members-op', { action: 'members' });
    const listed = (members.details as { members: Array<{ name: string; inline?: boolean }> }).members;
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'alan-reviewer-1' })]));
    expect(textOf(members)).toContain('- alan-reviewer-1: po-reviewer');

    await main.execute('send-by-identity', { action: 'send', to: 'alan-reviewer-1', message: 'by identity' });
    expect(received).toEqual([expect.stringContaining('by identity')]);

    intercom?.dispose?.();
    main.dispose();
  });

  it('words a missing-member error for its sender: team.* for main, report-back for a subagent', async () => {
    const service = new NativeTeamChannelService();
    const main = service.createRuntime(makePi() as never);
    const root = main.bindMainSession('missing-member-hints');
    const intercom = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'worker',
      runId: 'run-hint-1',
    });
    const send = () => main.execute('probe', { action: 'send', to: 'worker', message: 'hi' });
    await expect(send()).rejects.toMatchObject({ code: 'recipient_not_ready', retryable: true });
    const childTool = intercom!.bindRuntime(childRuntime(async () => undefined));

    const mainError = await main
      .execute('m1', { action: 'send', to: 'gone', message: 'hi' })
      .catch((error: Error) => error);
    expect((mainError as Error).message).toContain('team.members()');
    expect((mainError as Error).message).toContain('team.steer({ id, message })');
    expect((mainError as Error).message).toContain('intercom({"action":"members"})');

    const childError = await childTool
      .execute('c1', { action: 'send', to: 'gone', message: 'hi' })
      .catch((error: Error) => error);
    expect((childError as Error).message).toContain('intercom({"action":"members"})');
    expect((childError as Error).message).toContain('include it in your final answer for main');
    expect((childError as Error).message).not.toContain('team.steer');

    intercom?.dispose?.();
    await expect(send()).rejects.toMatchObject({ code: 'recipient_not_found', retryable: false });
    main.dispose();
  });

  it('caps intercom at 6 messages and 2 asks per recipient in 10 minutes; replies and retries stay free', async () => {
    vi.useFakeTimers();
    try {
      const observe = vi.fn();
      const service = new NativeTeamChannelService(observe);
      const main = service.createRuntime(makePi() as never);
      const root = main.bindMainSession('intercom-budget');
      const intercom = service.createNativeChildIntercom({
        rootSessionId: root.rootSessionId,
        agent: 'worker',
        runId: 'run-budget-1',
      });
      const childTool = intercom!.bindRuntime(childRuntime(async () => undefined));

      await main.execute('a1', { action: 'ask', to: 'worker', message: 'q1' });
      const asked = await main.execute('a2', { action: 'ask', to: 'worker', message: 'q2' });
      const askError = await main
        .execute('a3', { action: 'ask', to: 'worker', message: 'q3' })
        .catch((error: Error) => error);
      expect((askError as Error).message).toContain('[rate_limited]');
      for (const id of ['s1', 's2', 's3', 's4']) await main.execute(id, { action: 'send', to: 'worker', message: id });
      const mainError = await main
        .execute('s5', { action: 'send', to: 'worker', message: 's5' })
        .catch((error: Error) => error);
      expect((mainError as Error).message).toContain('[rate_limited]');
      expect((mainError as Error).message).toContain('Wait at least 600 seconds');
      expect((mainError as Error).message).toContain('fold your points');
      expect((mainError as Error).message).not.toContain('network.');
      // A retry of a delivered message returns its first outcome.
      await expect(main.execute('s4', { action: 'send', to: 'worker', message: 's4' })).resolves.toBeDefined();
      // Replies are free.
      const requestId = (asked.details as { requestId: string }).requestId;
      await expect(childTool.execute('r1', { action: 'reply', requestId, message: 'yes' })).resolves.toBeDefined();

      for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])
        await childTool.execute(id, { action: 'send', to: 'main', message: id });
      const childError = await childTool
        .execute('c7', { action: 'send', to: 'main', message: 'c7' })
        .catch((error: Error) => error);
      expect((childError as Error).message).toContain('final result for the main agent');
      expect((childError as Error).message).not.toContain('network.');

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      await expect(main.execute('s6', { action: 'send', to: 'worker', message: 'later' })).resolves.toBeDefined();
      // Telemetry counts outcomes and never carries message text.
      const events = observe.mock.calls.map(([name, attributes]) => ({ name, ...attributes }));
      expect(events).toContainEqual({
        name: 'po_team.intercom_sent',
        kind: 'ask',
        outcome: 'rate_limited',
        'team.role': 'main',
      });
      expect(events).toContainEqual({
        name: 'po_team.intercom_sent',
        kind: 'send',
        outcome: 'delivered',
        'team.role': 'main',
      });
      expect(events).toContainEqual({
        name: 'po_team.intercom_sent',
        kind: 'reply',
        outcome: 'delivered',
        'team.role': 'subagent',
      });
      expect(JSON.stringify(observe.mock.calls)).not.toMatch(/later|yes|q1/);
      intercom?.dispose?.();
      main.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an agent name two members share and lists their ids', async () => {
    const service = new NativeTeamChannelService();
    const main = service.createRuntime(makePi() as never);
    const root = main.bindMainSession('ambiguous-agent');
    const first = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'worker',
      identity: 'ada-worker-1',
      runId: 'run-amb-1',
    });
    const second = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'worker',
      identity: 'bo-worker-2',
      runId: 'run-amb-2',
    });
    first!.bindRuntime(childRuntime(async () => undefined));
    second!.bindRuntime(childRuntime(async () => undefined));

    const error = await main
      .execute('amb', { action: 'send', to: 'worker', message: 'hi' })
      .catch((caught: Error) => caught);
    expect((error as Error).message).toContain('[recipient_ambiguous]');
    expect((error as Error).message).toContain('ada-worker-1, bo-worker-2');
    await expect(main.execute('ok', { action: 'send', to: 'bo-worker-2', message: 'hi' })).resolves.toBeDefined();

    first?.dispose?.();
    second?.dispose?.();
    main.dispose();
  });
  it('marks an inline child in the roster, which its agent name cannot say', async () => {
    const service = new NativeTeamChannelService();
    const mainPi = makePi();
    const main = service.createRuntime(mainPi as never);
    const root = main.bindMainSession('identity-inline');
    const received: string[] = [];
    const intercom = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'po-developer',
      identity: 'bea-developer-2',
      inline: true,
      runId: 'run-identity-2',
    });
    const childTool = intercom?.bindRuntime(childRuntime(async (message) => void received.push(message)));

    const members = await main.execute('members-op', { action: 'members' });
    expect(textOf(members)).toContain('- bea-developer-2 (inline): po-developer');

    // The sender line the recipient reads carries the same marker.
    await childTool!.execute('send-to-main', { action: 'send', to: 'main', message: 'hello' });
    expect(mainPi.sendMessageCalls[0]?.message.content).toContain('bea-developer-2 (inline)');

    intercom?.dispose?.();
    main.dispose();
  });

  it('falls back to the run-id shape when no identity could be claimed', async () => {
    const service = new NativeTeamChannelService();
    const mainPi = makePi();
    const main = service.createRuntime(mainPi as never);
    const root = main.bindMainSession('identity-fallback');
    const intercom = service.createNativeChildIntercom({
      rootSessionId: root.rootSessionId,
      agent: 'worker',
      runId: 'abcdef1234567890',
    });
    intercom?.bindRuntime(childRuntime(async () => undefined));

    const members = await main.execute('members-op', { action: 'members' });
    const listed = (members.details as { members: Array<{ name: string }> }).members;
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'worker-abcdef12' })]));

    intercom?.dispose?.();
    main.dispose();
  });
  describe('async ask', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function setup(name: string, steer?: (message: string) => Promise<void>) {
      const service = new NativeTeamChannelService();
      const mainPi = makePi();
      const main = service.createRuntime(mainPi as never);
      const root = main.bindMainSession(name);
      const received: string[] = [];
      const intercom = service.createNativeChildIntercom({
        rootSessionId: root.rootSessionId,
        agent: 'worker',
        runId: `run-${name}`,
      })!;
      const childTool = intercom.bindRuntime(childRuntime(steer ?? (async (message) => void received.push(message))));
      const lastToMain = () => mainPi.sendMessageCalls.at(-1)?.message;
      return { main, mainPi, received, intercom, childTool, lastToMain };
    }

    it('returns at once and delivers the reply to the asker as a message, both directions', async () => {
      const { main, received, intercom, childTool, lastToMain } = setup('ask-both-ways');

      const asked = await main.execute('ask-child', { action: 'ask', to: 'worker', message: 'ready?' });
      const requestId = (asked.details as { requestId: string }).requestId;
      expect(asked.details).toMatchObject({ delivered: true, requestId: expect.any(String) });
      expect(received).toEqual([expect.stringContaining('ready?')]);
      await childTool.execute('reply-child', { action: 'reply', requestId, message: 'yes' });
      expect(lastToMain()).toMatchObject({
        content: expect.stringContaining(`Reply from worker-run-ask- [worker] to your question ${requestId}`),
        details: { kind: 'reply', message: 'yes', requestId },
      });
      await expect(childTool.execute('reply-again', { action: 'reply', requestId, message: 'yes' })).rejects.toThrow(
        'No open intercom ask',
      );

      const childAsk = await childTool.execute('ask-main', { action: 'ask', to: 'main', message: 'which db?' });
      const childRequestId = (childAsk.details as { requestId: string }).requestId;
      expect(lastToMain()).toMatchObject({ details: { kind: 'ask', message: 'which db?' } });
      await main.execute('reply-main', { action: 'reply', requestId: childRequestId, message: 'postgres' });
      expect(received.at(-1)).toContain(`Reply from main to your question ${childRequestId}.\n\npostgres`);

      // A retried tool call returns the first outcome without asking twice.
      const before = received.length;
      await main.execute('ask-child-retry', { action: 'ask', to: 'worker', message: 'again?' });
      await main.execute('ask-child-retry', { action: 'ask', to: 'worker', message: 'again?' });
      expect(received).toHaveLength(before + 1);

      intercom.dispose?.();
      main.dispose();
    });

    it('reminds the asker once after 3 minutes, keeps the ask open, and lets the child decide', async () => {
      vi.useFakeTimers();
      const { main, received, intercom, childTool, lastToMain } = setup('ask-reminder');
      const asked = await childTool.execute('ask-main', { action: 'ask', to: 'main', message: 'which db?' });
      const requestId = (asked.details as { requestId: string }).requestId;
      expect(lastToMain()?.details).toMatchObject({ kind: 'ask' });

      let held: boolean | undefined;
      void intercom.hold!().then((more) => (held = more));
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000 - 1);
      expect(held).toBeUndefined();
      expect(received).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      expect(held).toBe(true);
      expect(received).toEqual([expect.stringContaining(`No reply from main to your question ${requestId}.`)]);
      expect(received[0]).toContain('It is your call: keep working, ask again, or finish.');

      // The ask stays open: still pending for main, and a late reply still lands.
      const pending = await main.execute('pending-main', { action: 'pending' });
      expect(pending.details).toEqual({ pending: [{ id: requestId, from: 'worker-run-ask-' }] });
      await main.execute('late-reply', { action: 'reply', requestId, message: 'postgres' });
      expect(received.at(-1)).toContain('postgres');
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
      expect(received).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);

      // Nothing left to wait for once the deliveries are drained: the run may finish.
      await expect(intercom.hold!()).resolves.toBe(true);
      await expect(intercom.hold!()).resolves.toBe(false);
      await expect(main.execute('send-gone', { action: 'send', to: 'worker', message: 'hi' })).rejects.toThrow(
        'not found',
      );

      main.dispose();
    });

    it('holds a child open while its question is unanswered and releases it on the reply', async () => {
      const { main, intercom, childTool } = setup('ask-hold');
      const asked = await childTool.execute('ask-main', { action: 'ask', to: 'main', message: 'which db?' });
      const requestId = (asked.details as { requestId: string }).requestId;

      let held: boolean | undefined;
      const parked = intercom.hold!().then((more) => (held = more));
      await Promise.resolve();
      expect(held).toBeUndefined();
      await main.execute('reply-main', { action: 'reply', requestId, message: 'postgres' });
      await parked;
      expect(held).toBe(true);

      await expect(intercom.hold!()).resolves.toBe(true);
      await expect(intercom.hold!()).resolves.toBe(false);
      const members = await main.execute('members-op', { action: 'members' });
      expect((members.details as { members: Array<{ agent?: string }> }).members).toEqual([
        expect.objectContaining({ name: 'main' }),
      ]);
      main.dispose();
    });

    it('tells the asker at once when the asked member finishes without replying', async () => {
      vi.useFakeTimers();
      const { main, intercom, lastToMain } = setup('ask-target-gone');
      const asked = await main.execute('ask-child', { action: 'ask', to: 'worker', message: 'ready?' });
      const requestId = (asked.details as { requestId: string }).requestId;

      intercom.dispose?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(lastToMain()).toMatchObject({
        content: expect.stringContaining(`No reply from worker-run-ask- [worker] to your question ${requestId}.`),
        details: { kind: 'no_reply', requestId },
      });
      expect(lastToMain()?.content).toContain('It finished without replying.');
      expect(vi.getTimerCount()).toBe(0);
      main.dispose();
    });

    it('surfaces a failed hand-off and leaves no ask behind', async () => {
      const { main, intercom, childTool } = setup('ask-fails', async () => {
        throw new Error('lane closed');
      });
      await expect(main.execute('send-child', { action: 'send', to: 'worker', message: 'hi' })).rejects.toMatchObject({
        code: 'delivery_unconfirmed',
        retryable: false,
        message: expect.stringContaining('lane closed'),
      });
      await expect(main.execute('ask-child', { action: 'ask', to: 'worker', message: 'ready?' })).rejects.toMatchObject(
        {
          code: 'delivery_unconfirmed',
          retryable: false,
        },
      );
      const pending = await childTool.execute('pending-child', { action: 'pending' });
      expect(pending.details).toEqual({ pending: [] });
      intercom.dispose?.();
      main.dispose();
    });

    it('releases a parked hold with false when the channel is disposed', async () => {
      const { main, childTool, intercom } = setup('ask-dispose');
      await childTool.execute('ask-main', { action: 'ask', to: 'main', message: 'which db?' });
      const parked = intercom.hold!();
      main.dispose();
      await expect(parked).resolves.toBe(false);
    });
  });

  it('declares a flat schema the model can see and still validates each action', () => {
    const schema = TeamToolParamsSchema as unknown as { type: string; properties: object; oneOf?: unknown };
    expect(schema.type).toBe('object');
    expect(Object.keys(schema.properties)).toEqual(['action', 'to', 'message', 'urgent', 'requestId']);
    expect(schema.oneOf).toBeUndefined();
    expect(() => parseTeamToolParams({ action: 'send', message: 'hi' })).toThrow('requires to');
    expect(() => parseTeamToolParams({ action: 'ask', to: ' ', message: 'hi' })).toThrow('requires to');
    expect(() => parseTeamToolParams({ action: 'reply', message: 'hi' })).toThrow('requires requestId');
    expect(() => parseTeamToolParams({ action: 'ask', to: 'main', message: 'hi', timeoutMs: 5 })).toThrow(
      'does not accept: timeoutMs',
    );
  });

  it('isolates members by root session and releases a disposed root', async () => {
    const service = new NativeTeamChannelService();
    const first = service.createRuntime(makePi() as never);
    const second = service.createRuntime(makePi() as never);
    const firstRoot = first.bindMainSession('direct-first');
    second.bindMainSession('direct-second');
    const child = service.createNativeChildIntercom({
      rootSessionId: firstRoot.rootSessionId,
      agent: 'worker',
      runId: 'run-first',
    });
    child!.bindRuntime(childRuntime(async () => undefined));

    const secondMembers = await second.execute('members-second', { action: 'members' });
    expect((secondMembers.details as { members: Array<{ agent?: string }> }).members).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ agent: 'worker' })]),
    );
    await expect(
      second.execute('send-second', { action: 'send', to: 'worker', message: 'wrong root' }),
    ).rejects.toThrow('not found');

    first.dispose();
    expect(
      service.createNativeChildIntercom({ rootSessionId: firstRoot.rootSessionId, agent: 'late', runId: 'run-late' }),
    ).toBeUndefined();
    second.dispose();
  });
});
