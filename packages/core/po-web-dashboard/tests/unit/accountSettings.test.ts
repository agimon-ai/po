import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccountSettings } from '../../src/web/features/settings/AccountSettings';
import {
  isSelfHostShell,
  resolveProviderTargetMode,
  selfHostSignOut,
  setShellBridge,
  teamPageUrl,
} from '../../src/web/lib/selfHostShell';
import { settingsSectionGroups, settingsSections } from '../../src/web/lib/settingsSections';

const shellWith = (platform: string, signOut = vi.fn(async () => ({ signedIn: false }))) => {
  vi.stubGlobal('window', { poDesktop: { platform, cloud: { signOut } } });
  return signOut;
};
const docWith = (content?: string) => ({
  querySelector: (selector: string) =>
    selector === 'meta[name="po-team"]' && content !== undefined ? { getAttribute: () => content } : null,
});

it.each([
  [false, true, false, 'local'],
  [true, false, false, 'unresolved'],
  [true, true, false, 'unresolved'],
  [true, false, true, 'self-host-owner'],
  [true, true, true, 'hosted-org'],
] as const)(
  'resolves providers scope with selfHost=%s, hasTeamPage=%s, accountSettled=%s',
  (selfHost, hasTeamPage, accountSettled, expected) => {
    expect(resolveProviderTargetMode({ selfHost, hasTeamPage, accountSettled })).toBe(expected);
  },
);

describe('self-host account', () => {
  afterEach(() => {
    setShellBridge(undefined);
    vi.unstubAllGlobals();
  });

  it('offers sign-out only on a self-hosted shell, through its bridge', async () => {
    expect(isSelfHostShell()).toBe(false);
    expect(selfHostSignOut()).toBeUndefined();
    shellWith('desktop');
    expect(isSelfHostShell()).toBe(false);
    expect(selfHostSignOut()).toBeUndefined();
    const signOut = shellWith('self-host');
    expect(isSelfHostShell()).toBe(true);
    await selfHostSignOut()?.();
    expect(signOut).toHaveBeenCalledOnce();
  });

  it("offers sign-out from the shell's captured bridge when the page has no window.poDesktop", async () => {
    vi.stubGlobal('window', {});
    const signOut = vi.fn(async () => ({ signedIn: false }));
    setShellBridge({ platform: 'self-host', cloud: { signOut } });
    expect(isSelfHostShell()).toBe(true);
    expect(renderToStaticMarkup(createElement(AccountSettings))).toContain('data-testid="account-sign-out"');
    await selfHostSignOut()?.();
    expect(signOut).toHaveBeenCalledOnce();
    setShellBridge({ platform: 'desktop', cloud: { signOut } });
    expect(selfHostSignOut()).toBeUndefined();
  });

  it("reads the host's Team pages only as a same-origin path", () => {
    expect(teamPageUrl(docWith('/organization'))).toBe('/organization');
    for (const content of ['//evil.test/team', 'https://evil.test/team', '', undefined])
      expect(teamPageUrl(docWith(content)), String(content)).toBeUndefined();
    expect(teamPageUrl(undefined)).toBeUndefined();
  });

  it('adds the account page only when the caller admits the signed-in Worker origin', () => {
    expect(settingsSections('general').map((section) => section.id)).not.toContain('account');
    expect(settingsSections('general', { isSignedInWorkerOrigin: true }).map((section) => section.id)).toContain(
      'account',
    );
    expect(settingsSections('repository').map((section) => section.id)).not.toContain('account');
  });

  it('groups the account page under Global, never under a host', () => {
    const groups = settingsSectionGroups([{ id: 'local', name: 'This host' }], true);
    expect(groups.map((group) => group.label)).toEqual(['Global', 'Workspace', 'This browser']);
    expect(groups[0]?.sections.map((section) => section.id)).toEqual(
      expect.arrayContaining(['providers', 'account', 'account-preferences']),
    );
    expect(groups[2]?.sections.map((section) => section.id)).toEqual(['appearance', 'language', 'notifications']);
  });

  it('leaves remote control to the po-remote panel, so a Worker origin without it has no remote page', () => {
    expect(settingsSections('general').map((section) => section.id)).not.toContain('remote');
    expect(settingsSections('general', { isSignedInWorkerOrigin: true }).map((section) => section.id)).not.toContain(
      'remote',
    );
  });

  it('signs out when the host offers it, and no longer links a members page', () => {
    const html = renderToStaticMarkup(createElement(AccountSettings, { signOut: async () => undefined }));
    expect(html).toContain('data-testid="account-sign-out"');
    expect(html).not.toContain('Manage members');
    const bare = renderToStaticMarkup(createElement(AccountSettings, {}));
    expect(bare).not.toContain('account-sign-out');
  });
});

it('explains the real issuer and separate host capabilities without inventing device records', () => {
  const html = renderToStaticMarkup(createElement(AccountSettings, { issuer: 'https://home.example' }));
  expect(html).toContain('Account trusted devices (https://home.example)');
  for (const label of ['Connected devices', 'Paired phones', 'Active remote sessions']) expect(html).toContain(label);
  expect(html).not.toContain('iPhone');
  expect(renderToStaticMarkup(createElement(AccountSettings))).not.toContain('Account trusted devices');
});
