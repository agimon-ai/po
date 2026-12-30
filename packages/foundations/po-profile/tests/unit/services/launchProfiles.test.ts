import type { AgentProfile, InlineProfileInput } from '@agimon-ai/po-config/profiles';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listLaunchProfiles } from '../../../src/services/launchProfiles';
import { createProfileSources } from '../../../src/services/profileSources';
import type { ProfileScope } from '../../../src/services/profileSources/type';

const SECRET = 'launch-secret-SENTINEL';
const workspace: ProfileScope = { workspaceId: 'ws-1' };

const input = (name: string, extra: Partial<InlineProfileInput> = {}): InlineProfileInput => ({
  name,
  source: `test:${name}`,
  files: { 'SOUL.md': `${name} persona ${SECRET}` },
  ...extra,
});

const fileProfile = (name: string, extra: Partial<AgentProfile> = {}): AgentProfile => ({
  name,
  persona: `agents/${name}`,
  personaRoot: '/private/repo',
  env: { API_TOKEN: SECRET },
  ...extra,
});

const list = (
  files: AgentProfile[],
  sources: ReturnType<typeof createProfileSources> | undefined,
  options: { scope?: ProfileScope; signal?: AbortSignal; timeoutMs?: number } = {},
) =>
  listLaunchProfiles({
    files,
    sources,
    scope: options.scope ?? workspace,
    signal: options.signal ?? new AbortController().signal,
    timeoutMs: options.timeoutMs,
    invocation: { runExit: Effect.runPromiseExit },
  });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('listLaunchProfiles', () => {
  it('lists file profiles before anything is contributed, sorted by name', async () => {
    const catalog = await list([fileProfile('zed'), fileProfile('ada')], undefined);

    expect(catalog).toEqual({
      profiles: [
        { name: 'ada', sourceId: 'files' },
        { name: 'zed', sourceId: 'files' },
      ],
      readiness: 'ready',
    });
  });

  it('adds contributed profiles with their source id and lets a file profile keep a shared name', async () => {
    const sources = createProfileSources();
    sources.register('mail', { list: () => [input('ada'), input('bo')] });

    const catalog = await list([fileProfile('ada'), fileProfile('cy')], sources);

    expect(catalog.profiles.map(({ name, sourceId }) => [name, sourceId])).toEqual([
      ['ada', 'files'],
      ['bo', 'mail'],
      ['cy', 'files'],
    ]);
    expect(catalog.readiness).toBe('ready');
  });

  it('waits for the sources of the workspace before reading them', async () => {
    const sources = createProfileSources();
    let names: string[] = [];
    const seen = vi.fn((scope?: ProfileScope) =>
      scope?.workspaceId === 'ws-1' ? names.map((name) => input(name)) : [],
    );
    sources.register('mail', {
      list: seen,
      ready: async (scope) => {
        expect(scope).toEqual(workspace);
        await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
        names = ['bo'];
      },
    });

    const pending = list([], sources);
    await vi.advanceTimersByTimeAsync(2_000);
    const catalog = await pending;

    expect(catalog.profiles).toEqual([{ name: 'bo', sourceId: 'mail' }]);
    expect(catalog.readiness).toBe('ready');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers unavailable with what exists after ten seconds', async () => {
    const sources = createProfileSources();
    sources.register('mail', { list: () => [input('bo')], ready: () => new Promise<void>(() => undefined) });

    const pending = list([fileProfile('ada')], sources);
    await vi.advanceTimersByTimeAsync(10_000);
    const catalog = await pending;

    expect(catalog.readiness).toBe('unavailable');
    expect(catalog.profiles.map(({ name }) => name)).toEqual(['ada', 'bo']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers unavailable when a source fails and keeps the other profiles', async () => {
    const sources = createProfileSources();
    sources.register('broken', {
      list: () => [],
      ready: async () => {
        throw new Error(SECRET);
      },
    });
    sources.register('mail', { list: () => [input('bo')] });

    const catalog = await list([], sources);

    expect(catalog).toEqual({ profiles: [{ name: 'bo', sourceId: 'mail' }], readiness: 'unavailable' });
    expect(JSON.stringify(catalog)).not.toContain('SENTINEL');
  });

  it('carries only the presentation fields of an identity', async () => {
    const sources = createProfileSources();
    sources.register('mail', {
      list: () => [
        input('bo', {
          files: { 'profile.md': '---\nname: Bo\nicon: 🙂\nrole: Outreach\n---\nPersona.' },
          contact: 'bo@example.test',
        }),
      ],
    });

    const catalog = await list(
      [fileProfile('ada', { identity: { name: 'Ada', icon: 'A' } }), fileProfile('cy', { identity: {} })],
      sources,
    );

    expect(catalog.profiles.find(({ name }) => name === 'ada')?.identity).toEqual({ name: 'Ada', icon: 'A' });
    expect(catalog.profiles.find(({ name }) => name === 'bo')?.identity).toEqual({
      name: 'Bo',
      role: 'Outreach',
      contact: 'bo@example.test',
    });
    expect(catalog.profiles.find(({ name }) => name === 'cy')).not.toHaveProperty('identity');
    for (const profile of catalog.profiles) {
      expect(Object.keys(profile).every((key) => ['name', 'identity', 'sourceId'].includes(key))).toBe(true);
    }
  });

  it('never exposes environment, persona text or paths, bindings, credential references or secrets', async () => {
    const sources = createProfileSources();
    sources.register('mail', {
      list: () => [
        input('bo', {
          env: { MAILBOX_TOKEN: SECRET },
          integration: {
            provider: 'unsendbox',
            organizationId: 'org',
            mailboxId: 'box',
            credentialRef: 'cred-ref-SENTINEL',
            secrets: { PASSWORD: { credentialId: 'c', field: 'password', allowedOrigins: [] } },
          },
        }),
      ],
    });

    const body = JSON.stringify(
      await list(
        [
          fileProfile('ada', {
            integration: {
              provider: 'unsendbox',
              organizationId: 'org',
              mailboxId: 'box',
              credentialRef: 'cred-ref-SENTINEL',
              secrets: {},
            },
            personaPrompt: `persona ${SECRET}`,
            voice: { voice: 'Samantha' },
          }),
        ],
        sources,
      ),
    );

    for (const leaked of [SECRET, 'SENTINEL', 'API_TOKEN', 'MAILBOX_TOKEN', '/private/repo', 'agents/ada', 'test:bo']) {
      expect(body).not.toContain(leaked);
    }
    for (const field of [
      'env',
      'persona',
      'personaRoot',
      'personaPrompt',
      'integration',
      'credentialRef',
      'secrets',
      'voice',
    ]) {
      expect(body).not.toContain(`"${field}"`);
    }
  });

  it('rejects when the request goes away and releases its timer', async () => {
    const sources = createProfileSources();
    sources.register('mail', { list: () => [], ready: () => new Promise<void>(() => undefined) });
    const controller = new AbortController();

    const pending = list([], sources, { signal: controller.signal });
    const assertion = expect(pending).rejects.toThrow('gone');
    controller.abort(new Error('gone'));
    await assertion;

    expect(vi.getTimerCount()).toBe(0);
  });
});
