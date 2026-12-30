import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { createStartSessionTool, START_SESSION_TOOL_NAME, startCoordinatedSession } from '@agimon-ai/po-network';
import { describe, expect, it, vi } from 'vitest';

import { lastUserRequest } from '../../src/services/sessionSummary';

const options = (provenance: string | undefined, available = true) => {
  const startSession = vi.fn(async () => ({ sessionId: 'new-session' }));
  return {
    startSession,
    options: { provenance: () => provenance, coordination: () => (available ? { startSession } : undefined) },
  };
};

describe('startCoordinatedSession', () => {
  it('starts a briefed session for a coordinator and returns detached JSON', async () => {
    const host = options(COORDINATOR_SESSION_PROVENANCE);
    await expect(
      startCoordinatedSession(host.options, { name: ' Fix login ', brief: 'Make it pass.' }),
    ).resolves.toEqual({ sessionId: 'new-session' });
    expect(host.startSession).toHaveBeenCalledWith({ name: 'Fix login', brief: 'Make it pass.' });
  });

  it('forwards an explicit target to host authorization and rejects malformed target IDs', async () => {
    const host = options(COORDINATOR_SESSION_PROVENANCE);
    await startCoordinatedSession(host.options, { name: 'Task', brief: 'Do it', workspaceId: ' project ' });
    expect(host.startSession).toHaveBeenCalledWith({ name: 'Task', brief: 'Do it', workspaceId: 'project' });
    for (const workspaceId of ['', ' ', 42, null]) {
      await expect(
        startCoordinatedSession(host.options, { name: 'Task', brief: 'Do it', workspaceId }),
      ).rejects.toThrow('workspaceId must be');
    }
    expect(host.startSession).toHaveBeenCalledTimes(1);
    await expect(
      startCoordinatedSession(host.options, {
        name: 'n'.repeat(1000),
        brief: 'b'.repeat(100_001),
        workspaceId: 'w'.repeat(1000),
      }),
    ).resolves.toEqual({ sessionId: 'new-session' });
  });

  it('refuses a non-coordinator, a host without coordination, bad input and an aborted run', async () => {
    const plain = options(undefined);
    await expect(startCoordinatedSession(plain.options, { name: 'x', brief: 'y' })).rejects.toThrow(
      'Only a coordinator',
    );
    expect(plain.startSession).not.toHaveBeenCalled();
    await expect(
      startCoordinatedSession(options(COORDINATOR_SESSION_PROVENANCE, false).options, { name: 'x', brief: 'y' }),
    ).rejects.toThrow('cannot start sessions');
    const host = options(COORDINATOR_SESSION_PROVENANCE);
    await expect(startCoordinatedSession(host.options, { name: '', brief: 'y' })).rejects.toThrow('name must be');
    await expect(startCoordinatedSession(host.options, { name: 'x', brief: 'y', cwd: '/' })).rejects.toThrow(
      'Unknown field: cwd',
    );
    await expect(
      startCoordinatedSession(host.options, { name: 'x', brief: 'y' }, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(host.startSession).not.toHaveBeenCalled();
  });
});

describe('start_session tool', () => {
  it('is main-agent only and shares the refusal for non-coordinators', async () => {
    const plain = options('workflow-dispatcher');
    const tool = createStartSessionTool(plain.options);
    expect(tool.name).toBe(START_SESSION_TOOL_NAME);
    expect(tool.mainAgentOnly).toBe(true);
    await expect(
      tool.execute('call', { name: 'x', brief: 'y' }, undefined, undefined, undefined as never),
    ).rejects.toThrow('Only a coordinator');
    const host = options(COORDINATOR_SESSION_PROVENANCE);
    await expect(
      createStartSessionTool(host.options).execute(
        'call',
        { name: 'x', brief: 'y' },
        undefined,
        undefined,
        undefined as never,
      ),
    ).resolves.toMatchObject({
      details: { sessionId: 'new-session' },
    });
  });
});

describe('lastUserRequest', () => {
  const session = (entries: Record<string, unknown>[]) => ({
    async *entriesNewestFirst() {
      yield* entries;
    },
  });

  it('takes the newest user message as one line of at most 160 characters', async () => {
    const long = `Fix\tthe\u0007build ${'x'.repeat(300)}`;
    const summary = await lastUserRequest(
      session([
        { message: { role: 'assistant', content: 'done' } },
        { message: { role: 'user', content: [{ type: 'text', text: long }, { type: 'image' }] } },
        { message: { role: 'user', content: 'older' } },
      ]),
    );
    expect(summary).toHaveLength(160);
    expect(summary?.startsWith('Fix the build x')).toBe(true);
    await expect(lastUserRequest(session([]))).resolves.toBeUndefined();
  });

  it('previews the latest attributed human input, not a custom message that only claims a human sender', async () => {
    const input = {
      role: 'custom',
      customType: 'po-input',
      details: { sender: { kind: 'human', id: 'u-0123456789ab', name: 'Mira' } },
      content: 'Audit the docs folder for stale pages.',
    };
    await expect(
      lastUserRequest(
        session([
          { message: { ...input, content: 'An unverified custom message' } },
          { message: input, humanAuthor: { version: 1, profileId: 'u-0123456789ab', sessionId: 'docs' } },
          { message: { role: 'user', content: 'older' } },
        ]),
      ),
    ).resolves.toBe(input.content);
  });
});
