import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { SessionAdminResolved } from '@agimon-ai/po-core/help';
import { describe, expect, it, vi } from 'vitest';

import { sessionAdminNamespace } from '../../../src/services/sessionAdminNamespace';

function fixture(extra: Partial<SessionAdminResolved> = {}) {
  const reviewed = {
    name: 'Developer',
    workspaceId: 'one',
    workspaceName: 'Home',
    fingerprint: 'revision',
    assistant: false,
    ...extra,
  };
  const host = {
    listWorkspaces: vi.fn(async () => [{ id: 'one', name: 'Home', root: 'private' }]),
    resolve: vi.fn(async () => ({ ...reviewed })),
    create: vi.fn(async () => ({ sessionId: 'new' })),
    markAssistant: vi.fn(async () => undefined),
    prompt: vi.fn(async () => undefined),
  };
  let active = true;
  const namespace = sessionAdminNamespace(
    host,
    () => {
      if (!active) throw new Error('Help disabled');
    },
    'source',
  );
  const bind = (override: Partial<PoCodemodeRun> = {}) =>
    namespace.bind({
      sessionId: 'source',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: vi.fn(),
      approvedCall: { approvalId: 'approval', strictArgs: true },
      ...override,
    }) as { create(input: unknown): Promise<unknown>; listWorkspaces(): Promise<unknown> };
  return {
    bind,
    namespace,
    host,
    reviewed,
    disable: () => {
      active = false;
    },
  };
}

describe('Help session creation replay', () => {
  it('replays the serialized, resolved approval rather than the original defaulted input', async () => {
    const { namespace, bind, host, reviewed } = fixture({ profile: 'dev' });
    const policy = namespace.approval?.create;
    if (policy?.requirement !== 'human' || !policy.resolve) throw new Error('Missing human approval');
    const saved = await policy.resolve([{ name: reviewed.name }]);
    expect(saved).toEqual([reviewed]);
    expect(host.create).not.toHaveBeenCalled();
    const [input] = JSON.parse(JSON.stringify(saved));
    await bind().create(input);
    expect(host.create).toHaveBeenCalledExactlyOnceWith(reviewed);
  });
  it('stops after creation if Help is revoked while the host is working', async () => {
    const { bind, disable, host, reviewed } = fixture({ prompt: 'Start' });
    host.create.mockImplementation(async () => {
      disable();
      return { sessionId: 'new' };
    });
    expect(await bind().create(reviewed)).toMatchObject({ sessionId: 'new', prompt: 'not_sent' });
    expect(host.prompt).not.toHaveBeenCalled();
  });
  it('lists detached public fields and refuses retained references after Help closes', async () => {
    const { bind, disable, host, reviewed } = fixture();
    const api = bind({ approvedCall: undefined });
    expect(await api.listWorkspaces()).toEqual([{ id: 'one', name: 'Home' }]);
    const approved = bind();
    disable();
    await expect(api.listWorkspaces()).rejects.toThrow('disabled');
    await expect(approved.create(reviewed)).rejects.toThrow('disabled');
    expect(host.create).not.toHaveBeenCalled();
  });
  it('requires a foreground main caller in the same session and exact approved replay', async () => {
    const { bind, host, reviewed } = fixture();
    expect(() => bind({ sessionId: 'other' })).toThrow('another session');
    for (const input of [
      { caller: 'child' as const },
      { background: true },
      { approvedCall: undefined },
      { approvedCall: { approvalId: 'non-strict' } },
    ]) {
      await expect(bind(input).create(reviewed)).rejects.toThrow();
    }
    expect(host.resolve).not.toHaveBeenCalled();
    expect(host.create).not.toHaveBeenCalled();
  });
  it('refuses changed profile or workspace admission and revocation during resolution', async () => {
    for (const drift of [{ profile: 'different' }, { fingerprint: 'changed' }, { workspaceId: 'other' }, {}]) {
      const { bind, reviewed, host, disable } = fixture({ profile: 'dev' });
      host.resolve.mockImplementation(async () => {
        if (!Object.keys(drift).length) disable();
        return { ...reviewed, ...drift };
      });
      await expect(bind().create(reviewed)).rejects.toThrow();
      expect(host.create).not.toHaveBeenCalled();
    }
  });
  it('creates an ordinary idle session once even on concurrent replay', async () => {
    const { bind, host, reviewed } = fixture();
    const first = bind().create(reviewed);
    await expect(bind().create(reviewed)).rejects.toThrow('already');
    expect(await first).toEqual({
      created: true,
      sessionId: 'new',
      assistant: 'not_requested',
      prompt: 'not_requested',
    });
    expect(host.create).toHaveBeenCalledExactlyOnceWith(reviewed);
    expect(host.markAssistant).not.toHaveBeenCalled();
    expect(host.prompt).not.toHaveBeenCalled();
  });
  it('confirms trusted designation before delivering the exact initial prompt', async () => {
    const { bind, host, reviewed } = fixture({ assistant: true, prompt: 'Review tests.' });
    expect(await bind().create(reviewed)).toMatchObject({ assistant: 'confirmed', prompt: 'sent' });
    expect(host.create).toHaveBeenCalledBefore(host.markAssistant);
    expect(host.markAssistant).toHaveBeenCalledExactlyOnceWith('new');
    expect(host.markAssistant).toHaveBeenCalledBefore(host.prompt);
    expect(host.prompt).toHaveBeenCalledExactlyOnceWith('new', 'Review tests.');
  });
  it('does not retry an uncertain create', async () => {
    const { bind, host, reviewed } = fixture();
    host.create.mockRejectedValue(new Error('lost response'));
    await expect(bind().create(reviewed)).rejects.toThrow('lost response');
    await expect(bind().create(reviewed)).rejects.toThrow('already');
    expect(host.create).toHaveBeenCalledOnce();
  });
  it('keeps the ID and withholds the prompt when designation is uncertain', async () => {
    const { bind, host, reviewed } = fixture({ assistant: true, prompt: 'Start' });
    host.markAssistant.mockRejectedValue(new Error('lost response'));
    expect(await bind().create(reviewed)).toEqual({
      created: true,
      sessionId: 'new',
      assistant: 'unconfirmed',
      prompt: 'not_sent',
    });
    expect(host.prompt).not.toHaveBeenCalled();
  });
  it('never resends an unconfirmed prompt', async () => {
    const { bind, host, reviewed } = fixture({ prompt: 'Start' });
    host.prompt.mockRejectedValue(new Error('lost response'));
    expect(await bind().create(reviewed)).toEqual({
      created: true,
      sessionId: 'new',
      assistant: 'not_requested',
      prompt: 'unconfirmed',
    });
    await expect(bind().create(reviewed)).rejects.toThrow('already');
    expect(host.prompt).toHaveBeenCalledOnce();
    expect(host.create).toHaveBeenCalledOnce();
  });
});
