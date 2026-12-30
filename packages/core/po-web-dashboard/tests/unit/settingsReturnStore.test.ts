import { beforeEach, describe, expect, it } from 'vitest';

import {
  classifySettingsOrigin,
  installSettingsReturnObserver,
  recordSettingsTransition,
  resetSettingsReturn,
  resolveSettingsReturnTarget,
  settingsReturnStore,
  settingsReturnLink,
} from '../../src/web/stores/settingsReturnStore';

describe('settingsReturnStore', () => {
  beforeEach(() => {
    resetSettingsReturn();
  });

  it('classifies home, workspace, and session origins while ignoring settings routes', () => {
    expect(classifySettingsOrigin('/')).toEqual({ kind: 'home' });
    expect(classifySettingsOrigin('')).toEqual({ kind: 'home' });
    expect(classifySettingsOrigin('/workspace/ws%201')).toEqual({ kind: 'workspace', workspaceId: 'ws 1' });
    expect(classifySettingsOrigin('/session/host%3Asess-1')).toEqual({ kind: 'session', sessionId: 'host:sess-1' });
    expect(classifySettingsOrigin('/settings')).toBeUndefined();
    expect(classifySettingsOrigin('/settings/metrics')).toBeUndefined();
    const tab = classifySettingsOrigin('/session/host%2Fsess-1/files%20tab');
    expect(tab).toEqual({ kind: 'session', sessionId: 'host/sess-1', tab: 'files tab' });
    expect(settingsReturnLink(tab!)).toEqual({
      to: '/session/$sessionId/$tabId',
      params: { sessionId: 'host/sess-1', tabId: 'files tab' },
    });
  });

  it('records all three transitions into /settings/* via installSettingsReturnObserver', () => {
    const listeners: Array<(event: { fromLocation?: { pathname: string }; toLocation: { pathname: string } }) => void> =
      [];
    const unsubscribe = installSettingsReturnObserver({
      subscribe(_event, fn) {
        listeners.push(fn);
        return () => {
          const index = listeners.indexOf(fn);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
    });

    const navigate = (from: string | undefined, to: string) => {
      for (const listener of listeners) {
        listener({
          ...(from === undefined ? {} : { fromLocation: { pathname: from } }),
          toLocation: { pathname: to },
        });
      }
    };

    navigate('/', '/settings/metrics');
    expect(settingsReturnStore.state.origin).toEqual({ kind: 'home' });

    navigate('/workspace/ws-alpha', '/settings/metrics');
    expect(settingsReturnStore.state.origin).toEqual({ kind: 'workspace', workspaceId: 'ws-alpha' });

    navigate('/session/s-42', '/settings/metrics');
    expect(settingsReturnStore.state.origin).toEqual({ kind: 'session', sessionId: 's-42' });

    // Switching sections inside /settings/* preserves the recorded origin.
    navigate('/settings/metrics', '/settings/providers');
    expect(settingsReturnStore.state.origin).toEqual({ kind: 'session', sessionId: 's-42' });

    unsubscribe();
    navigate('/', '/settings/metrics');
    expect(settingsReturnStore.state.origin).toEqual({ kind: 'session', sessionId: 's-42' });
  });

  it.each(['/plugins', '/plugins/local%3Avoice'])('preserves only allowed search and the hash from %s', (pathname) => {
    const search = {
      workspace: 'host/workspace',
      tab: 'library',
      q: 'voice notes',
      category: 'tools',
      preset: 'team',
      scope: 'host',
    };
    const pluginId = pathname === '/plugins' ? undefined : 'local:voice';
    const hash = pluginId ? 'settings' : 'results';
    const listener = { notify: recordSettingsTransition };
    installSettingsReturnObserver({
      subscribe(_event, fn) {
        listener.notify = (fromLocation, toLocation) => {
          if (typeof fromLocation === 'object' && typeof toLocation === 'object') fn({ fromLocation, toLocation });
        };
        return () => {};
      },
    });
    listener.notify(
      { pathname, search: { ...search, ignored: 'remove me' }, hash: `#${hash}` },
      { pathname: '/settings/voice' },
    );
    const origin = settingsReturnStore.state.origin;
    expect(origin).toEqual({ kind: 'plugins', ...(pluginId ? { pluginId } : {}), search, hash });
    expect(
      resolveSettingsReturnTarget(
        origin,
        'active',
        () => true,
        () => true,
      ),
    ).toBe(origin);
    expect(settingsReturnLink(origin!)).toEqual(
      pluginId ? { to: '/plugins/$pluginId', params: { pluginId }, search, hash } : { to: '/plugins', search, hash },
    );
    expect(
      classifySettingsOrigin({
        pathname,
        search: { tab: 'bad', scope: 'bad', q: 1, category: '', preset: [], workspace: '' },
        hash: '#',
      }),
    ).toMatchObject({ kind: 'plugins', search: {} });
  });

  it('consumes Back to Voice without replacing the outer return target', () => {
    const voice = { pathname: '/settings/voice', search: { workspace: 'ws' } };
    const providers = { pathname: '/settings/providers', search: { workspace: 'ws' }, hash: 'chat-models' };
    recordSettingsTransition('/session/s-42/files', voice);
    recordSettingsTransition(voice, providers);
    expect(settingsReturnStore.state.previousSettingsSection).toEqual({ section: 'voice', workspaceId: 'ws' });
    recordSettingsTransition(providers, { ...providers, hash: 'po-features' });
    expect(settingsReturnStore.state.previousSettingsSection?.section).toBe('voice');
    recordSettingsTransition(providers, voice);
    expect(settingsReturnStore.state.previousSettingsSection).toBeUndefined();
    expect(settingsReturnStore.state.origin).toEqual({ kind: 'session', sessionId: 's-42', tab: 'files' });
  });

  it('falls back to activeSessionId or home when target was removed or on deep link', () => {
    expect(
      resolveSettingsReturnTarget(
        { kind: 'workspace', workspaceId: 'gone' },
        'active-1',
        () => true,
        () => false,
      ),
    ).toEqual({ kind: 'session', sessionId: 'active-1' });

    expect(
      resolveSettingsReturnTarget(
        { kind: 'session', sessionId: 'gone' },
        null,
        () => false,
        () => true,
      ),
    ).toEqual({ kind: 'home' });

    // Deep-link fallback (no origin recorded): preserves activeId if present, else home.
    expect(
      resolveSettingsReturnTarget(
        undefined,
        'active-2',
        () => true,
        () => true,
      ),
    ).toEqual({
      kind: 'session',
      sessionId: 'active-2',
    });
    expect(
      resolveSettingsReturnTarget(
        undefined,
        null,
        () => true,
        () => true,
      ),
    ).toEqual({ kind: 'home' });
  });
});
