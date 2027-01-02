import { createHash } from 'node:crypto';

import { PO_SESSION_ADMIN_CONTRACT, PO_SESSION_ADMIN_SERVICE, SessionAdminHost } from '@agimon-ai/po-core/help';
import { describe, expect, it, vi } from 'vitest';

import {
  createSessionAdminHost,
  serializeProfileFingerprint,
  type SessionAdminHostOptions,
  type SessionAdminHostWorkspace,
  type SessionAdminResolvedProfile,
} from '../../src/builders/server/sessionAdminHost';

function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

function createHarness(overrides: Partial<SessionAdminHostOptions> = {}) {
  let authorized = true;
  let currentWorkspaceId: string | undefined = 'ws-main';
  let workspaces: SessionAdminHostWorkspace[] = [
    { id: 'ws-main', name: 'Main Repo', root: '/repos/main', kind: 'workspace', available: true },
    { id: 'ws-web', name: 'Web App', root: '/repos/web', kind: 'workspace', available: true },
    { id: 'ws-general', name: 'Default', root: '/tmp/general', kind: 'session', available: true },
    { id: 'ws-offline', name: 'Offline Repo', root: '/repos/offline', kind: 'workspace', available: false },
  ];
  const profileConfigs = new Map<string, Record<string, unknown>>([
    ['ws-main:default', { name: 'developer', preset: 'dev', model: 'claude' }],
    ['ws-main:developer', { name: 'developer', preset: 'dev', model: 'claude' }],
    ['ws-web:frontend', { name: 'frontend', preset: 'web', domains: ['ui'] }],
  ]);

  const createSession = vi.fn(async (req: Parameters<SessionAdminHostOptions['createSession']>[0]) => ({
    sessionId: `sess-${req.workspaceId}-1`,
  }));
  const markAssistant = vi.fn(async (_sessionId: string) => true);
  const promptSession = vi.fn(async (_sessionId: string, _prompt: string) => undefined);
  const resolveProfile = vi.fn(
    async (
      workspace: SessionAdminHostWorkspace,
      requestedProfile: string | undefined,
    ): Promise<SessionAdminResolvedProfile> => {
      if (requestedProfile !== undefined) {
        const key = `${workspace.id}:${requestedProfile}`;
        const def = profileConfigs.get(key);
        if (!def) throw new Error(`Profile '${requestedProfile}' is unavailable.`);
        return {
          profile: requestedProfile,
          profileFingerprint: serializeProfileFingerprint(def),
        };
      }
      const def = profileConfigs.get(`${workspace.id}:default`);
      if (!def) return {};
      return {
        profile: String(def.name),
        profileFingerprint: serializeProfileFingerprint(def),
      };
    },
  );

  const service = createSessionAdminHost({
    isAuthorized: () => authorized,
    currentWorkspaceId: () => currentWorkspaceId,
    workspaces: () => workspaces,
    resolveProfile,
    createSession,
    markAssistant,
    promptSession,
    sessions: () => [],
    requestDomains: async () => Response.json({}),
    sha256,
    ...overrides,
  });

  return {
    service,
    createSession,
    markAssistant,
    promptSession,
    resolveProfile,
    profileConfigs,
    setAuthorized: (next: boolean) => {
      authorized = next;
    },
    setCurrentWorkspaceId: (next: string | undefined) => {
      currentWorkspaceId = next;
    },
    setWorkspaces: (next: SessionAdminHostWorkspace[]) => {
      workspaces = next;
    },
  };
}

describe('PO_SESSION_ADMIN_CONTRACT', () => {
  it('exports the session-scoped contract and SessionAdminHost alias from @agimon-ai/po-core/help', () => {
    expect(PO_SESSION_ADMIN_SERVICE).toBe('po/session-admin');
    expect(SessionAdminHost).toBe(PO_SESSION_ADMIN_CONTRACT);
    expect(PO_SESSION_ADMIN_CONTRACT.name).toBe('po/session-admin');
    expect(PO_SESSION_ADMIN_CONTRACT.scope).toBe('session');
  });
});

describe('createSessionAdminHost', () => {
  it('lists only authorized, available non-session workspaces without exposing filesystem roots', async () => {
    const h = createHarness();
    const list = await h.service.listWorkspaces();
    expect(list).toEqual([
      { id: 'ws-main', name: 'Main Repo' },
      { id: 'ws-web', name: 'Web App' },
    ]);
    for (const item of list) {
      expect(Object.keys(item).sort()).toEqual(['id', 'name']);
    }
  });

  it('refuses listWorkspaces and resolve when caller loses owner-origin authorization', async () => {
    const h = createHarness();
    h.setAuthorized(false);
    await expect(h.service.listWorkspaces()).rejects.toThrow(/host-owner session/i);
    await expect(h.service.resolve({ name: 'Worker' })).rejects.toThrow(/host-owner session/i);
  });

  it('resolves defaults from the current workspace and normal profile selection', async () => {
    const h = createHarness();
    const resolved = await h.service.resolve({ name: '  Backend Worker  ' });
    expect(resolved).toMatchObject({
      name: 'Backend Worker',
      workspaceId: 'ws-main',
      workspaceName: 'Main Repo',
      profile: 'developer',
      assistant: false,
    });
    expect(resolved.prompt).toBeUndefined();
    expect(resolved.fingerprint).toBeTruthy();
  });

  it('requires an explicit workspaceId when the current session has no authorized workspace', async () => {
    const h = createHarness();
    h.setCurrentWorkspaceId('ws-general');
    await expect(h.service.resolve({ name: 'Worker' })).rejects.toThrow(/specify workspaceId explicitly/i);
  });

  it('rejects arbitrary folder paths, session-kind workspaces, and unavailable workspaces', async () => {
    const h = createHarness();
    await expect(h.service.resolve({ name: 'Worker', workspaceId: '/etc/passwd' })).rejects.toThrow(
      /not an authorized/i,
    );
    await expect(h.service.resolve({ name: 'Worker', workspaceId: 'ws-general' })).rejects.toThrow(
      /not an authorized/i,
    );
    await expect(h.service.resolve({ name: 'Worker', workspaceId: 'ws-offline' })).rejects.toThrow(
      /not an authorized/i,
    );
  });

  it('creates an ordinary session without coordinator provenance and without exposing post-create operations', async () => {
    const h = createHarness();
    const resolved = await h.service.resolve({ name: 'Review Helper', workspaceId: 'ws-web' });
    expect(resolved.profile).toBeUndefined();

    const created = await h.service.create(resolved);
    expect(created).toEqual({ sessionId: 'sess-ws-web-1' });
    expect(h.createSession).toHaveBeenCalledWith({
      workspaceId: 'ws-web',
      cwd: '/repos/web',
      name: 'Review Helper',
    });

    await expect(h.service.markAssistant(created.sessionId)).rejects.toThrow(/Only a session created/i);
    await expect(h.service.prompt(created.sessionId, 'Hello')).rejects.toThrow(/Only a session created/i);
  });

  it('detects material profile settings drift and workspace root drift between resolve and create', async () => {
    const h = createHarness();
    const resolved = await h.service.resolve({ name: 'Frontend Dev', workspaceId: 'ws-web', profile: 'frontend' });

    // Material profile setting changes before replay
    h.profileConfigs.set('ws-web:frontend', { name: 'frontend', preset: 'web', domains: ['ui', 'admin'] });
    await expect(h.service.create(resolved)).rejects.toThrow(/changed since approval/i);
    expect(h.createSession).not.toHaveBeenCalled();

    // Restore profile, change workspace root
    h.profileConfigs.set('ws-web:frontend', { name: 'frontend', preset: 'web', domains: ['ui'] });
    h.setWorkspaces([{ id: 'ws-web', name: 'Web App', root: '/repos/web-moved', kind: 'workspace', available: true }]);
    await expect(h.service.create(resolved)).rejects.toThrow(/changed since approval/i);
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('rechecks authorization immediately before createSession after awaiting resolveProfile', async () => {
    const h = createHarness();
    const resolved = await h.service.resolve({ name: 'Worker', workspaceId: 'ws-web', profile: 'frontend' });

    h.resolveProfile.mockImplementationOnce(async () => {
      h.setAuthorized(false);
      return {
        profile: 'frontend',
        profileFingerprint: serializeProfileFingerprint({ name: 'frontend', preset: 'web', domains: ['ui'] }),
      };
    });

    await expect(h.service.create(resolved)).rejects.toThrow(/host-owner session/i);
    expect(h.createSession).not.toHaveBeenCalled();
  });

  it('enforces confirmed trust before prompt, exact prompt matching, and single-use cleanup', async () => {
    const h = createHarness();
    const resolved = await h.service.resolve({
      name: 'Frontend Assistant',
      workspaceId: 'ws-web',
      profile: 'frontend',
      assistant: true,
      prompt: 'Check the failing tests.',
    });

    const { sessionId } = await h.service.create(resolved);

    // Prompt cannot run before trusted assistant designation is confirmed
    await expect(h.service.prompt(sessionId, 'Check the failing tests.')).rejects.toThrow(
      /must be confirmed before sending/i,
    );
    expect(h.promptSession).not.toHaveBeenCalled();

    // Confirm trusted assistant
    await h.service.markAssistant(sessionId);
    expect(h.markAssistant).toHaveBeenCalledWith(sessionId);

    // markAssistant cannot run twice
    await expect(h.service.markAssistant(sessionId)).rejects.toThrow(/already processed/i);

    // Mismatched prompt is refused
    await expect(h.service.prompt(sessionId, 'Different prompt')).rejects.toThrow(
      /does not match the approved prompt/i,
    );
    expect(h.promptSession).not.toHaveBeenCalled();

    // Exact approved prompt succeeds once
    await h.service.prompt(sessionId, 'Check the failing tests.');
    expect(h.promptSession).toHaveBeenCalledWith(sessionId, 'Check the failing tests.');

    // Entry is removed after single use
    await expect(h.service.prompt(sessionId, 'Check the failing tests.')).rejects.toThrow(/Only a session created/i);
  });

  it('blocks prompt and removes tracking entry when trusted assistant confirmation fails', async () => {
    const h = createHarness();
    h.markAssistant.mockResolvedValueOnce(false);

    const resolved = await h.service.resolve({
      name: 'Trusted Worker',
      assistant: true,
      prompt: 'Start working.',
    });
    const { sessionId } = await h.service.create(resolved);

    await expect(h.service.markAssistant(sessionId)).rejects.toThrow(/could not be confirmed/i);
    await expect(h.service.prompt(sessionId, 'Start working.')).rejects.toThrow(/Only a session created/i);
    expect(h.promptSession).not.toHaveBeenCalled();
  });

  it('serializes profile fingerprints deterministically regardless of object key order', () => {
    const a = serializeProfileFingerprint({ b: 2, a: { y: true, x: [1, 2] } });
    const b = serializeProfileFingerprint({ a: { x: [1, 2], y: true }, b: 2 });
    const c = serializeProfileFingerprint({ a: { x: [2, 1], y: true }, b: 2 });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('changing the domains of another session', () => {
  function domainsHarness() {
    let current = ['development'];
    const picks: unknown[] = [];
    const sessions = [
      { id: 'target', name: 'Design work', workspaceId: 'ws-web' },
      { id: 'general', name: '', workspaceId: 'ws-general' },
      { id: 'offline', name: 'Offline', workspaceId: 'ws-offline' },
      { id: 'detached', name: 'Detached' },
    ];
    const harness = createHarness({
      sessions: () => sessions,
      requestDomains: async (_sessionId, request) => {
        const path = new URL(request.url).pathname;
        if (path === '/current') return Response.json({ domains: current });
        if (path === '/options')
          return Response.json({ options: ['development', 'design'].map((id) => ({ id, label: id })) });
        picks.push(await request.json());
        return Response.json({ id: 'switch', status: 'accepted' });
      },
    });
    return {
      ...harness,
      picks,
      sessions,
      setCurrent: (next: string[]) => {
        current = next;
      },
    };
  }

  it('lists sessions in available workspaces on this host, including the default one', async () => {
    const h = domainsHarness();
    expect(await h.service.listSessions()).toEqual([
      { id: 'target', name: 'Design work', workspaceId: 'ws-web', workspaceName: 'Web App' },
      { id: 'general', name: 'general', workspaceId: 'ws-general', workspaceName: 'Default' },
    ]);
    h.setWorkspaces([{ id: 'ws-web', root: '/repos/web', sandbox: 'box' }]);
    expect(await h.service.listSessions()).toEqual([]);
  });

  it("switches through the target's own domains API", async () => {
    const h = domainsHarness();
    const resolved = await h.service.resolveDomains({ sessionId: 'target', domains: ['design'] });
    expect(resolved).toEqual({
      sessionId: 'target',
      sessionName: 'Design work',
      workspaceId: 'ws-web',
      workspaceName: 'Web App',
      currentDomains: ['development'],
      domains: ['design'],
    });
    expect(h.picks).toEqual([]);
    expect(await h.service.setDomains(resolved, 'request')).toEqual({ status: 'accepted' });
    expect(h.picks).toEqual([{ requestId: 'request', domains: ['design'] }]);
  });

  it('refuses unlisted sessions, unknown domains, stale approvals and lost authorization', async () => {
    const h = domainsHarness();
    await expect(h.service.resolveDomains({ sessionId: 'offline', domains: [] })).rejects.toThrow(/another open/i);
    await expect(h.service.resolveDomains({ sessionId: 'target', domains: ['nope'] })).rejects.toThrow(
      /Available: development, design/,
    );
    const resolved = await h.service.resolveDomains({ sessionId: 'target', domains: ['design'] });
    h.setCurrent(['development', 'design']);
    await expect(h.service.setDomains(resolved, 'request')).rejects.toThrow(/changed since approval/i);
    h.setCurrent(['development']);
    h.setAuthorized(false);
    await expect(h.service.setDomains(resolved, 'request')).rejects.toThrow(/host-owner session/i);
    h.setAuthorized(true);
    h.sessions.length = 0;
    await expect(h.service.setDomains(resolved, 'request')).rejects.toThrow(/another open/i);
    expect(h.picks).toEqual([]);
  });
});
