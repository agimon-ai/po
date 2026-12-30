// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const localFetch = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: localFetch } }));
vi.mock('@agimon-ai/po-core/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-core/web')>()),
  pluginApiUrl: (_scope: unknown, plugin: string, path: string) => `/api/plugins/${plugin}${path}`,
}));

import { OrgLibrary } from '../../src/web/features/plugins/OrgLibrary';

const pin = {
  org: 'test-org',
  name: 'test-plugin',
  version: '1.0.0',
  kind: 'agent',
  sha256: 'a'.repeat(64),
  integrity: 'sha512-YQ==',
  size: 42,
  removed: false,
};

afterEach(() => {
  document.head.querySelectorAll('meta[name="po-team"], meta[name="po-self-host"]').forEach((meta) => meta.remove());
  localFetch.mockReset();
  vi.unstubAllGlobals();
});

it.each(['owner', 'member', 'desktop'] as const)(
  'selects the library transport and controls for %s',
  async (context) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const cloudFetch = vi.fn();
    vi.stubGlobal('fetch', cloudFetch);
    const local = context === 'desktop';
    vi.stubGlobal('poDesktop', { platform: local ? 'darwin' : 'self-host' });
    if (local) {
      localFetch.mockResolvedValueOnce(
        Response.json({ releases: [{ ...pin, issuer: 'https://po.test' }], pins: [], offline: false }),
      );
    } else {
      document.head.insertAdjacentHTML(
        'beforeend',
        '<meta name="po-self-host" content="1"><meta name="po-team" content="/organization">',
      );
      cloudFetch.mockResolvedValueOnce(
        Response.json({ session: { org: pin.org, orgName: 'Test Team', role: context } }),
      );
      cloudFetch.mockResolvedValueOnce(
        Response.json({
          releases: [{ ...pin, enabled: false, uploader: 'tester', cloud: { status: 'agent-resources', reason: '' } }],
        }),
      );
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(OrgLibrary)));
      if (local) {
        expect(localFetch).toHaveBeenCalledExactlyOnceWith('/api/plugins/marketplace/org-library');
        expect(cloudFetch).not.toHaveBeenCalled();
      } else {
        expect(localFetch).not.toHaveBeenCalled();
        expect(cloudFetch.mock.calls.map(([url]) => url)).toEqual([
          '/api/auth/bootstrap',
          '/hosts/cloud/api/plugins/library/releases',
        ]);
        expect(cloudFetch.mock.calls[1][1].headers).toEqual({ 'x-po-org': pin.org });
      }
      const buttons = Array.from(container.querySelectorAll('button'), (button) => button.textContent);
      expect(buttons.includes('Upload plugin')).toBe(context === 'owner');
      expect(buttons.includes('Enable for Test Team cloud')).toBe(context === 'owner');
      expect(buttons.includes('Enable on this computer')).toBe(local);
      expect(container.textContent).toContain(pin.name);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('separates the personal library from the read-only organization for a Cloud member', async () => {
  vi.stubGlobal('poDesktop', { platform: 'self-host' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.head.insertAdjacentHTML(
    'beforeend',
    '<meta name="po-self-host" content="1"><meta name="po-team" content="/organization">',
  );
  const session = () => Response.json({ session: { userId: 'u', role: 'member', org: pin.org } });
  const release = { ...pin, enabled: false, uploader: 'u', cloud: { status: 'agent-resources', reason: '' } };
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(Response.json({ releases: [release] }))
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(Response.json({ releases: [{ ...release, personalOwner: 'u', name: 'private-plugin' }] })),
  );
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement<{ embedded: boolean }>(OrgLibrary, { embedded: true })));
    expect(container.textContent).not.toContain('Upload plugin');
    await act(async () =>
      Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Personal library')!
        .click(),
    );
    expect(container.textContent).toContain('private-plugin');
    expect(container.textContent).not.toContain(pin.name);
    expect(container.textContent).toContain('Upload plugin');
  } finally {
    await act(async () => root.unmount());
  }
});
