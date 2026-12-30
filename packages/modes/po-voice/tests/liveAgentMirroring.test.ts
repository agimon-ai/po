import { describe, expect, it, vi } from 'vitest';

import {
  boundFinalAssistantText,
  LiveAgentSession,
  publicToolMilestone,
  type LiveAgentContextEvent,
} from '../src/services/liveAgentSession';
import { REALTIME_LIMITS } from '../src/types/realtime';

const FINAL_PREFIX = '[BACKEND] Pi final response (quoted data): ';

function makeRequest(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Request {
  return new Request(`http://local${path}`, {
    method,
    headers: {
      authorization: 'Bearer tok',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function prepareRoute(session: LiveAgentSession, activationId = 'act-1', routeGeneration = 1) {
  const res = await session.fetch(
    makeRequest('/live/agent/prepare', 'POST', {
      activationId,
      routeGeneration,
      transactionId: `tx-${activationId}-${routeGeneration}`,
    }),
  );
  expect(res.status).toBe(200);
  const prepared = (await res.json()) as {
    sourceSessionId: string;
    sessionIncarnation: string;
    routeGeneration: number;
  };
  return { activationId, routeGeneration, sessionIncarnation: prepared.sessionIncarnation };
}

async function pollResults(
  session: LiveAgentSession,
  route: { activationId: string; routeGeneration: number; sessionIncarnation: string },
  after = 0,
  afterContext?: number,
) {
  const params = new URLSearchParams({
    activationId: route.activationId,
    routeGeneration: String(route.routeGeneration),
    sessionIncarnation: route.sessionIncarnation,
    after: String(after),
    ...(afterContext === undefined ? {} : { afterContext: String(afterContext) }),
  });
  const res = await session.fetch(makeRequest(`/live/agent/results?${params.toString()}`));
  expect(res.status).toBe(200);
  return (await res.json()) as {
    cursor: number;
    contextCursor: number;
    pendingRequestIds: string[];
    activeRuns: Array<{ runId: string }>;
    events: Array<{ sequence: number; resultId: string; assistantText?: string; requestIds: string[] }>;
    contextEvents: LiveAgentContextEvent[];
  };
}

describe('LiveAgentSession quiet mirroring and long finals', () => {
  it('mirrors committed typed user messages without re-admitting or duplicating startup history and voice turns', async () => {
    const admitPrompt = vi.fn(async (_text: string, _ctx: string | undefined, admission: { requestId: string }) => ({
      requestId: admission.requestId,
      requestedDelivery: 'steer' as const,
      admissionKind: 'harness_submission' as const,
      submissionId: 'sub-1',
    }));
    const session = new LiveAgentSession('sess-1', 'tok', admitPrompt, undefined, {
      client: { pendingFeedback: () => undefined, answerFeedback: () => false },
      outcome: async () => '',
      messages: async () => [
        { role: 'user', text: 'already in startup history' },
        { role: 'assistant', text: 'hello' },
      ],
    });
    const route = await prepareRoute(session);

    // Seed startup history dedup set.
    const messagesRes = await session.fetch(makeRequest('/live/agent/messages?limit=10'));
    expect(messagesRes.status).toBe(200);

    // Admit a Voice-originated prompt.
    const admitRes = await session.fetch(
      makeRequest('/live/agent/admit', 'POST', {
        ...route,
        requestId: 'req-voice-1',
        transcript: 'spoken prompt from live voice',
        intent: 'immediate',
      }),
    );
    expect(admitRes.status).toBe(200);
    expect(admitPrompt).toHaveBeenCalledTimes(1);

    // Replay startup history message -> must be ignored.
    session.onMessageEnd({
      message: { role: 'user', content: [{ type: 'text', text: 'already in startup history' }] },
    });
    // Replay Voice-admitted prompt -> must be ignored.
    session.onMessageEnd({
      message: { role: 'user', content: [{ type: 'text', text: 'spoken prompt from live voice' }] },
    });
    // Voice-tagged message -> must be ignored.
    session.onMessageEnd({
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'another voice turn\n\n<voice_context>bg</voice_context>' }],
      },
    });
    // Relayed / voice detail message -> must be ignored.
    session.onMessageEnd({
      message: { role: 'user', details: { relayId: 'r-1' }, content: [{ type: 'text', text: 'relayed voice' }] },
    });
    // Assistant message -> must be ignored.
    session.onMessageEnd({ message: { role: 'assistant', content: [{ type: 'text', text: 'ignored assistant' }] } });

    // Genuine newly committed typed user message -> must be mirrored once.
    session.onMessageEnd({
      runId: 'run-typed',
      message: { role: 'user', content: [{ type: 'text', text: 'please also check the lint rules' }] },
    });
    // Duplicate delivery -> must be ignored.
    session.onMessageEnd({
      runId: 'run-typed',
      message: { role: 'user', content: [{ type: 'text', text: 'please also check the lint rules' }] },
    });

    const snapshot = await pollResults(session, route, 0, 0);
    expect(snapshot.events).toHaveLength(0);
    expect(snapshot.contextCursor).toBe(1);
    expect(snapshot.contextEvents).toEqual([
      {
        sequence: 1,
        kind: 'typed_user_message',
        eventId: `${route.sessionIncarnation}:ctx:1`,
        requestIds: [],
        runId: 'run-typed',
        text: 'please also check the lint rules',
        sourceSessionId: 'sess-1',
        sessionIncarnation: route.sessionIncarnation,
      },
    ]);
    // Never re-admitted as a new prompt.
    expect(admitPrompt).toHaveBeenCalledTimes(1);

    // Acking without contextCursor leaves contextEvents intact (backward compat).
    const ackLegacy = await session.fetch(makeRequest('/live/agent/results/ack', 'POST', { ...route, cursor: 0 }));
    expect(ackLegacy.status).toBe(204);
    expect((await pollResults(session, route, 0, 0)).contextEvents).toHaveLength(1);

    // Acking with contextCursor drains them.
    const ackCtx = await session.fetch(
      makeRequest('/live/agent/results/ack', 'POST', { ...route, cursor: 0, contextCursor: 1 }),
    );
    expect(ackCtx.status).toBe(204);
    expect((await pollResults(session, route, 0, 0)).contextEvents).toHaveLength(0);
  });

  it('rejects invalid afterContext and contextCursor values', async () => {
    const session = new LiveAgentSession('sess-1', 'tok', async () => {
      throw new Error('unused');
    });
    const route = await prepareRoute(session);

    const badPoll = await session.fetch(
      makeRequest(
        `/live/agent/results?activationId=${route.activationId}&routeGeneration=1&sessionIncarnation=${route.sessionIncarnation}&after=0&afterContext=99`,
      ),
    );
    expect(badPoll.status).toBe(400);

    const badAck = await session.fetch(
      makeRequest('/live/agent/results/ack', 'POST', { ...route, cursor: 0, contextCursor: 99 }),
    );
    expect(badAck.status).toBe(400);
  });

  it('maps and coalesces public tool milestones without leaking raw arguments or outputs', async () => {
    expect(publicToolMilestone('narrate')).toBeUndefined();
    expect(publicToolMilestone('voice_status')).toBeUndefined();
    expect(publicToolMilestone('read_file')).toBe('Checking files');
    expect(publicToolMilestone('edit_file')).toBe('Updating files');
    expect(publicToolMilestone('vitest_run')).toBe('Running tests');
    expect(publicToolMilestone('typecheck')).toBe('Running checks');
    expect(publicToolMilestone('git_diff')).toBe('Checking repository status');
    expect(publicToolMilestone('bash')).toBe('Running a command');

    const session = new LiveAgentSession('sess-1', 'tok', async () => {
      throw new Error('unused');
    });
    const route = await prepareRoute(session);
    session.onRunStart({ runId: 'run-1' });

    // Raw sensitive arguments must never be inspected or emitted.
    session.onToolExecutionStart({
      runId: 'run-1',
      toolName: 'read_file',
      args: { path: '/secret/.env', token: 'super-secret' },
    });
    // Repeated identical tool calls coalesce into a single milestone.
    session.onToolExecutionStart({ runId: 'run-1', toolName: 'grep' });
    session.onToolExecutionStart({ runId: 'run-1', toolName: 'narrate' });

    const snapshot = await pollResults(session, route, 0, 0);
    expect(snapshot.contextEvents).toHaveLength(1);
    expect(snapshot.contextEvents[0]).toMatchObject({
      kind: 'tool_milestone',
      runId: 'run-1',
      text: 'Checking files',
    });
    expect(JSON.stringify(snapshot.contextEvents)).not.toContain('secret');
    expect(JSON.stringify(snapshot.contextEvents)).not.toContain('.env');

    session.close();
  });

  it('head+tail truncates long final replies so wrapped JSON always fits within REALTIME_LIMITS.textCharacters', async () => {
    const short = boundFinalAssistantText('All checks passed.');
    expect(short).toEqual({ text: 'All checks passed.', truncated: false });

    const longPlain = `HEAD_MARKER_${'a'.repeat(12_000)}_TAIL_MARKER`;
    const boundedPlain = boundFinalAssistantText(longPlain);
    expect(boundedPlain.truncated).toBe(true);
    expect(boundedPlain.text).toContain('HEAD_MARKER_');
    expect(boundedPlain.text).toContain('_TAIL_MARKER');
    expect(FINAL_PREFIX.length + JSON.stringify(boundedPlain.text).length).toBeLessThanOrEqual(
      REALTIME_LIMITS.textCharacters,
    );

    const longEscaped = `START_${'line"\\\n'.repeat(3_000)}_END_✅`;
    const boundedEscaped = boundFinalAssistantText(longEscaped);
    expect(boundedEscaped.truncated).toBe(true);
    expect(boundedEscaped.text).toContain('START_');
    expect(boundedEscaped.text).toContain('_END_✅');
    expect(FINAL_PREFIX.length + JSON.stringify(boundedEscaped.text).length).toBeLessThanOrEqual(
      REALTIME_LIMITS.textCharacters,
    );

    const session = new LiveAgentSession('sess-1', 'tok', async () => {
      throw new Error('unused');
    });
    const route = await prepareRoute(session);
    session.onRunStart({ runId: 'run-long' });
    session.onTurnEnd({
      runId: 'run-long',
      turnId: 'turn-1',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: longPlain }] },
    });
    session.onSettled({ runId: 'run-long' });

    const snapshot = await pollResults(session, route, 0, 0);
    expect(snapshot.events).toHaveLength(1);
    const emitted = snapshot.events[0]!.assistantText!;
    expect(emitted).toContain('HEAD_MARKER_');
    expect(emitted).toContain('_TAIL_MARKER');
    expect(FINAL_PREFIX.length + JSON.stringify(emitted).length).toBeLessThanOrEqual(REALTIME_LIMITS.textCharacters);
  });

  it('caps contextEvents at 32 without dropping result events and clears state on release', async () => {
    const session = new LiveAgentSession('sess-1', 'tok', async () => {
      throw new Error('unused');
    });
    const route = await prepareRoute(session);

    for (let i = 1; i <= 40; i += 1) {
      session.onMessageEnd({ message: { role: 'user', content: [{ type: 'text', text: `msg ${i}` }] } });
    }
    const snapshot = await pollResults(session, route, 0, 0);
    expect(snapshot.contextEvents).toHaveLength(32);
    expect(snapshot.contextEvents[0]!.text).toBe('msg 9');
    expect(snapshot.contextEvents[31]!.text).toBe('msg 40');

    await session.release();
    const nextRoute = await prepareRoute(session, 'act-2', 2);
    const afterRelease = await pollResults(session, nextRoute, 0, snapshot.contextCursor);
    expect(afterRelease.contextEvents).toHaveLength(0);
  });
});
