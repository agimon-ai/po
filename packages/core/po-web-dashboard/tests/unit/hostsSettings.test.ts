import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { DeploymentSettings } from '../../src/web/features/settings/DeploymentSettings';
import {
  EmptyHost,
  HostList,
  HostsSettings,
  hostKeyFor,
  hostSessionPath,
  isQuickTunnel,
  namedHosts,
} from '../../src/web/features/settings/HostsSettings';
import { setWebPluginHostPlatform } from '../../src/web/lib/pluginRegistry';
import { settingsSection, settingsSectionGroups, settingsSections } from '../../src/web/lib/settingsSections';

describe('hosts settings', () => {
  it('excludes the reserved proxy and never assigns its key', () => {
    const studio = { hostKey: 'studio', label: 'Studio', origin: 'https://studio.example' };
    expect(namedHosts([{ ...studio, hostKey: 'cloud' }, studio])).toEqual([studio]);
    expect(hostKeyFor('Cloud', [])).toBe('cloud-2');
  });
  it('keeps an empty host in settings rather than opening home or another host', () => {
    expect(hostSessionPath('studio', [])).toBeUndefined();
    expect(hostSessionPath('studio', ['studio-2/s'])).toBeUndefined();
    expect(hostSessionPath('studio', ['other/s', 'studio/s'])).toBe('/session/studio%2Fs');
  });
  it('shows open and tab-only status only for the matching proxy and origin', () => {
    const host = { hostKey: 'studio', label: 'Studio', origin: 'https://studio.example' };
    const props = { hosts: [host], onOpen: () => undefined, onConnect: () => undefined, onForget: () => undefined };
    const active = renderToStaticMarkup(createElement(HostList, { ...props, connected: [host] }));
    for (const label of ['Connected', 'This tab only', 'Open', 'Actions for Studio']) expect(active).toContain(label);
    const other = renderToStaticMarkup(
      createElement(HostList, {
        ...props,
        connected: [
          { ...host, origin: 'https://other.example' },
          { ...host, hostKey: 'other' },
        ],
      }),
    );
    expect(other).toContain('Not paired');
    expect(other).toContain('Connect');
    expect(other).not.toContain('This tab only');
    const empty = renderToStaticMarkup(createElement(EmptyHost, { host, onBack: () => undefined }));
    expect(empty).toContain('No sessions on Studio');
    expect(empty).toContain('Back to hosts');
  });
  it('refuses quick tunnels and accepts named hosts', () => {
    expect(isQuickTunnel('https://abc-def.trycloudflare.com')).toBe(true);
    expect(isQuickTunnel('https://ABC.TryCloudflare.com.')).toBe(true);
    expect(isQuickTunnel('https://studio.example.com')).toBe(false);
    expect(isQuickTunnel('not a url')).toBe(false);
  });

  it('derives a server-valid, unique host key from the label', () => {
    expect(hostKeyFor('Travel Mac!', [])).toBe('travel-mac');
    expect(hostKeyFor('***', [])).toBe('host');
    const taken = [{ hostKey: 'studio', origin: 'https://a.example', label: 'Studio' }];
    expect(hostKeyFor('Studio', taken)).toBe('studio-2');
    expect(hostKeyFor('x'.repeat(200), [])).toMatch(/^[A-Za-z0-9_-]{1,80}$/u);
  });

  it('renders the loading state before the host table answers', () => {
    const markup = renderToStaticMarkup(
      createElement(HostsSettings, { request: () => new Promise<Response>(() => {}) }),
    );
    expect(markup).toContain('data-testid="hosts-settings"');
    expect(markup).toContain('role="status"');
  });
  it('offers deployment only on Desktop and opens Cloudflare without passing credentials', () => {
    expect(settingsSection('deployment')).toBeUndefined();
    setWebPluginHostPlatform('desktop');
    try {
      expect(settingsSection('deployment')?.label).toBe('Deployment');
      expect(settingsSection('deployment', true)).toBeUndefined();
      const groups = settingsSectionGroups([], false, 'general', { scope: 'host' });
      expect(groups.flatMap(({ sections }) => sections).filter(({ id }) => id === 'deployment')).toHaveLength(1);
      const remote = '11111111-1111-4111-8111-111111111111';
      expect(settingsSection(remote + '/deployment')).toBeUndefined();
      const html = renderToStaticMarkup(createElement(DeploymentSettings));
      const links = [...html.matchAll(/<a [^>]+>/g)].map(([tag]) => tag);
      expect(links).toHaveLength(4);
      for (const [index, project] of ['images', 'providers', 'codemode', 'main'].entries()) {
        expect(links[index]).toContain(
          `href="https://deploy.workers.cloudflare.com/?url=https://github.com/agimon-ai/po/tree/main/templates/po-cloudflare-worker/${project}"`,
        );
        expect(links[index]).toContain('target="_blank"');
        expect(links[index]).toContain('rel="noopener noreferrer"');
      }
    } finally {
      setWebPluginHostPlatform(undefined);
    }
  });

  it('offers Hosts only when the local presentation origin admits host management', () => {
    expect(settingsSection('hosts')).toBeUndefined();
    expect(settingsSections('general').some(({ id }) => id === 'hosts')).toBe(false);
    expect(settingsSection('hosts', false, { canManageHosts: true })?.id).toBe('hosts');
    expect(settingsSections('repository', { canManageHosts: true }).some(({ id }) => id === 'hosts')).toBe(false);
    const remote = '11111111-1111-4111-8111-111111111111';
    expect(
      settingsSections('general', { hostId: remote, canManageHosts: true }).some(({ id }) => id.endsWith('/hosts')),
    ).toBe(false);
  });

  it('opens Hosts from the top bar instead of listing it in the menu', () => {
    const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], false, 'general', {
      canManageHosts: true,
    });
    expect(groups.find(({ label }) => label === 'This browser')?.sections.map(({ id }) => id)).toEqual([
      'appearance',
      'language',
      'notifications',
    ]);
    expect(groups.some(({ sections }) => sections.some(({ id }) => id === 'hosts'))).toBe(false);
    // The page itself still resolves, so the top bar's Manage hosts and old links keep working.
    expect(settingsSection('hosts', false, { canManageHosts: true })?.id).toBe('hosts');
  });
});
