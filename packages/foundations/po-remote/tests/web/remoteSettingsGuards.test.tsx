// @vitest-environment jsdom
import { resetLocaleForTests } from '@agimon-ai/po-core/web';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { remoteView } from '../../src/extensions/(frontend)/_components/Remote.fixture';
import { RemoteAccessOptions } from '../../src/extensions/(frontend)/_components/RemoteAccessOptions';
import { TunnelMethodSwitch } from '../../src/extensions/(frontend)/_components/TunnelMethodFields';
import { remoteAccessStore } from '../../src/extensions/(frontend)/_lib/remoteAccessStore';
import { activeTunnel } from '../../src/extensions/(frontend)/_lib/remoteSummary';
import {
  editedProfiles,
  rememberDraft,
  routeSurvives,
  switchWarning,
} from '../../src/extensions/(frontend)/_lib/tunnelOptions';
import { resetUiState } from '../../src/extensions/(frontend)/_lib/uiState';
import { TunnelSettings } from '../../src/extensions/(frontend)/setting/_components/TunnelSettings';
import type { RemoteAccessSettings, RemoteAccessStateView, TunnelConfig } from '../../src/types/remoteAccess';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** Feeds the saved method back in, as RemoteControlSettings does. */
function BoundTunnelSettings() {
  const tunnel = useStore(remoteAccessStore, (state) => state.view!.settings.tunnel);
  return <TunnelSettings tunnel={tunnel} />;
}

const roots: Root[] = [];
const settingsWrites: unknown[] = [];

beforeEach(() => {
  settingsWrites.length = 0;
  resetUiState();
  // Same seam the story fixture binds: record settings writes, answer everything else empty.
  bindBrowserTransport({
    active: () => false,
    fetch: async (input: string, init?: RequestInit) => {
      if (input.endsWith('/settings') && init?.method === 'PUT') {
        const patch = JSON.parse(init.body as string) as Partial<RemoteAccessSettings>;
        settingsWrites.push(patch);
        // Merges profiles by kind, as the server does.
        const current = remoteAccessStore.state.view?.settings ?? remoteView.settings;
        const tunnelProfiles = { ...current.tunnelProfiles, ...patch.tunnelProfiles };
        return Response.json({ settings: { ...current, ...patch, tunnelProfiles } });
      }
      return Response.json({});
    },
  });
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
    resetLocaleForTests();
  });
  document.body.replaceChildren();
});

async function render(node: ReactNode, view: RemoteAccessStateView): Promise<HTMLElement> {
  remoteAccessStore.setState((state) => ({ ...state, step: 'options', busy: false, view }));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(node));
  return container;
}

/** React tracks the value setter, so set it natively and dispatch the event React listens for. */
async function type(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('(d) renders a saved Tailcat method, which has no hostname, and saves it without throwing', async () => {
  const tunnel: TunnelConfig = { kind: 'tailcat' };
  const page = await render(<BoundTunnelSettings />, {
    ...remoteView,
    settings: { ...remoteView.settings, tunnel: { kind: 'quick' } },
  });
  const card = page.querySelector<HTMLElement>('[data-testid="remote-tunnel-tailcat"]')!;
  await act(async () => card.click());
  expect(card.getAttribute('data-state')).toBe('checked');
  const save = page.querySelector<HTMLButtonElement>('[data-testid="remote-tunnel-save"]')!;
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  expect(settingsWrites).toEqual([{ tunnel }]);
});

it('(d) treats a saved named method missing its hostname as empty instead of crashing', async () => {
  const broken = { kind: 'named' } as TunnelConfig;
  const page = await render(<BoundTunnelSettings />, {
    ...remoteView,
    settings: { ...remoteView.settings, tunnel: broken },
  });
  expect(page.querySelector('[data-testid="remote-tunnel-settings"]')).not.toBeNull();
  expect(page.querySelector<HTMLButtonElement>('[data-testid="remote-tunnel-save"]')!.disabled).toBe(true);
});

it('(e) never saves an empty or zero minute limit, and saves a valid one', async () => {
  const page = await render(<RemoteAccessOptions />, {
    ...remoteView,
    settings: { ...remoteView.settings, autoCloseEnabled: true, autoCloseMinutes: 30 },
  });
  const input = page.querySelector<HTMLInputElement>('[data-testid="remote-autoclose-minutes"]')!;
  await type(input, '');
  expect(input.getAttribute('aria-invalid')).toBe('true');
  await type(input, '0');
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(settingsWrites).toEqual([]);
  await type(input, '45');
  await vi.waitFor(() => expect(settingsWrites).toEqual([{ autoCloseMinutes: 45 }]));
});

const REPAIR = 'Devices paired through Quick tunnel will need to pair again.';
const RECONNECT = 'Connected devices will disconnect briefly and reconnect.';

it('warns that a route change needs pairing again, and keeps Po Cloud devices in dual mode', () => {
  expect(switchWarning({ kind: 'quick' }, { kind: 'tailcat' }, false)).toBe(REPAIR);
  expect(switchWarning({ kind: 'quick' }, { kind: 'tailcat' }, true)).toBe(
    `${REPAIR} Po Cloud devices stay connected.`,
  );
  // A quick tunnel mints a new address on every start, so even restarting it changes the route.
  expect(routeSurvives({ kind: 'quick' }, { kind: 'quick' })).toBe(false);
  expect(
    routeSurvives({ kind: 'named', hostname: 'a.example.com' }, { kind: 'named', hostname: 'b.example.com' }),
  ).toBe(false);
  expect(
    routeSurvives({ kind: 'named', hostname: 'po.example.com' }, { kind: 'tailscale', hostname: 'po.example.com' }),
  ).toBe(false);
});

it('warns only of a brief reconnect when the same route survives the restart', () => {
  const named: TunnelConfig = { kind: 'named', hostname: 'po.example.com' };
  expect(switchWarning(named, { ...named, tokenFile: '~/po.token' }, true)).toBe(RECONNECT);
  const tailscale: TunnelConfig = { kind: 'tailscale', hostname: 'laptop.tailnet.ts.net' };
  expect(switchWarning(tailscale, { ...tailscale, publish: true }, false)).toBe(RECONNECT);
  expect(switchWarning({ kind: 'tailcat' }, { kind: 'tailcat' }, false)).toBe(RECONNECT);
});

async function openSwitch(on: boolean, view: RemoteAccessStateView, onRestart = vi.fn(), onTurnOn = vi.fn()) {
  const page = await render(<TunnelMethodSwitch on={on} onRestart={onRestart} onTurnOn={onTurnOn} />, view);
  await act(async () => page.querySelector<HTMLButtonElement>('[data-testid="remote-switch-open"]')!.click());
  return page;
}

it('while on, waits for Save and restart to apply, then saves and restarts', async () => {
  const onRestart = vi.fn();
  const page = await openSwitch(true, { ...remoteView, status: 'on' }, onRestart);
  await act(async () => page.querySelector<HTMLElement>('[data-testid="remote-switch-tailcat"]')!.click());
  expect(settingsWrites).toEqual([]);
  expect(page.querySelector('[data-testid="remote-switch-warning"]')!.textContent).toBe(REPAIR);
  await act(async () => page.querySelector<HTMLButtonElement>('[data-testid="remote-switch-restart"]')!.click());
  expect(settingsWrites).toEqual([{ tunnel: { kind: 'tailcat' } }]);
  expect(onRestart).toHaveBeenCalledOnce();
});

it('while off, saves Tailcat with one tap and holds Named until its hostname is valid', async () => {
  const onTurnOn = vi.fn();
  const page = await openSwitch(false, remoteView, vi.fn(), onTurnOn);
  await act(async () => page.querySelector<HTMLElement>('[data-testid="remote-switch-tailcat"]')!.click());
  await vi.waitFor(() => expect(settingsWrites).toEqual([{ tunnel: { kind: 'tailcat' } }]));

  await act(async () => page.querySelector<HTMLButtonElement>('[data-testid="remote-switch-open"]')!.click());
  await act(async () => page.querySelector<HTMLElement>('[data-testid="remote-switch-named"]')!.click());
  const turnOn = page.querySelector<HTMLButtonElement>('[data-testid="remote-switch-turn-on"]')!;
  expect(turnOn.disabled).toBe(true);
  await type(page.querySelector<HTMLInputElement>('[data-testid="remote-switch-hostname"]')!, 'po.example.com');
  expect(turnOn.disabled).toBe(false);
  await act(async () => turnOn.click());
  expect(settingsWrites.at(-1)).toEqual({ tunnel: { kind: 'named', hostname: 'po.example.com' } });
  expect(onTurnOn).toHaveBeenCalledOnce();
});

it('never disables the selected method, only unselected unavailable ones', async () => {
  const page = await openSwitch(false, { ...remoteView, available: { cloudflared: false, tailcat: false } });
  expect(page.querySelector('[data-testid="remote-switch-quick"]')!.hasAttribute('data-disabled')).toBe(false);
  expect(page.querySelector('[data-testid="remote-switch-quick-reason"]')!.textContent).toContain(
    'choose another method',
  );
  expect(page.querySelector('[data-testid="remote-switch-tailcat"]')!.hasAttribute('data-disabled')).toBe(true);
  expect(page.querySelector('[data-testid="remote-switch-tailscale"]')!.hasAttribute('data-disabled')).toBe(false);
});

it('locks the picker read-only while local network HTTPS is on', async () => {
  const lan = await openSwitch(false, { ...remoteView, transport: 'lan' });
  expect(lan.querySelector('[data-testid="remote-switch-lan"]')).not.toBeNull();
  expect(lan.querySelector('[data-testid="remote-switch-quick"]')!.hasAttribute('data-disabled')).toBe(true);
});

const named = { kind: 'named', hostname: 'a.example.com', tokenFile: '/keys/a' } as const;
const tailscale = { kind: 'tailscale', hostname: 'po.tail1234.ts.net' } as const;

function input(page: HTMLElement, id: string): HTMLInputElement {
  return page.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
}

async function click(page: HTMLElement, id: string): Promise<void> {
  await act(async () => page.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click());
}

it('keeps typed Named and Tailscale fields through Quick in the settings editor, and saves both', async () => {
  const page = await render(<BoundTunnelSettings />, remoteView);
  await click(page, 'remote-tunnel-named');
  await type(input(page, 'remote-tunnel-hostname'), 'po.example.com');
  await type(input(page, 'remote-tunnel-token-file'), '/keys/po');
  await click(page, 'remote-tunnel-tailscale');
  await type(input(page, 'remote-tunnel-tailscale-hostname'), tailscale.hostname);
  await click(page, 'remote-tunnel-quick');
  // Quick is already saved, but the other methods' edits still need saving.
  expect(page.querySelector<HTMLButtonElement>('[data-testid="remote-tunnel-save"]')!.disabled).toBe(false);
  await click(page, 'remote-tunnel-named');
  expect(input(page, 'remote-tunnel-hostname').value).toBe('po.example.com');
  expect(input(page, 'remote-tunnel-token-file').value).toBe('/keys/po');
  await click(page, 'remote-tunnel-tailscale');
  expect(input(page, 'remote-tunnel-tailscale-hostname').value).toBe(tailscale.hostname);
  await click(page, 'remote-tunnel-save');
  expect(settingsWrites).toEqual([
    {
      tunnel: tailscale,
      tunnelProfiles: { named: { kind: 'named', hostname: 'po.example.com', tokenFile: '/keys/po' } },
    },
  ]);
});

it('keeps typed fields through Quick in the dialog switch, and Cancel discards them', async () => {
  const page = await openSwitch(true, { ...remoteView, status: 'on' });
  await click(page, 'remote-switch-named');
  await type(input(page, 'remote-switch-hostname'), 'po.example.com');
  await click(page, 'remote-switch-tailscale');
  await type(input(page, 'remote-switch-tailscale-hostname'), tailscale.hostname);
  await click(page, 'remote-switch-quick');
  expect(page.querySelector('[data-testid="remote-switch-save"]')).not.toBeNull();
  await click(page, 'remote-switch-named');
  expect(input(page, 'remote-switch-hostname').value).toBe('po.example.com');
  await click(page, 'remote-switch-tailscale');
  expect(input(page, 'remote-switch-tailscale-hostname').value).toBe(tailscale.hostname);
  await click(page, 'remote-switch-close');
  await click(page, 'remote-switch-open');
  await click(page, 'remote-switch-named');
  expect(input(page, 'remote-switch-hostname').value).toBe('');
  expect(settingsWrites).toEqual([]);
});

it('takes another editor’s newer Named save, and never resends the untouched Named draft', async () => {
  const settings = { ...remoteView.settings, tunnel: named, tunnelProfiles: { named } };
  const page = await render(<BoundTunnelSettings />, { ...remoteView, settings });
  await click(page, 'remote-tunnel-tailscale');
  await type(input(page, 'remote-tunnel-tailscale-hostname'), tailscale.hostname);
  const newer = { ...named, hostname: 'b.example.com' };
  await act(async () =>
    remoteAccessStore.setState((state) => ({
      ...state,
      view: { ...state.view!, settings: { ...settings, tunnel: newer, tunnelProfiles: { named: newer } } },
    })),
  );
  await click(page, 'remote-tunnel-named');
  expect(input(page, 'remote-tunnel-hostname').value).toBe('b.example.com');
  await click(page, 'remote-tunnel-tailscale');
  await click(page, 'remote-tunnel-save');
  expect(settingsWrites).toEqual([{ tunnel: tailscale }]);
});

it('keeps an incomplete Named draft through a one-tap Quick save', async () => {
  const page = await openSwitch(false, remoteView);
  await click(page, 'remote-switch-named');
  await type(input(page, 'remote-switch-token-file'), '/keys/po');
  await click(page, 'remote-switch-quick');
  await vi.waitFor(() => expect(settingsWrites).toEqual([{ tunnel: { kind: 'quick' } }]));
  await click(page, 'remote-switch-open');
  await click(page, 'remote-switch-named');
  expect(input(page, 'remote-switch-token-file').value).toBe('/keys/po');
});

it('sends the Named edit with the first one-tap Quick click', async () => {
  const page = await openSwitch(false, remoteView);
  await click(page, 'remote-switch-named');
  await type(input(page, 'remote-switch-hostname'), 'po.example.com');
  await click(page, 'remote-switch-quick');
  await vi.waitFor(() =>
    expect(settingsWrites).toEqual([
      { tunnel: { kind: 'quick' }, tunnelProfiles: { named: { kind: 'named', hostname: 'po.example.com' } } },
    ]),
  );
});

const unapplied: RemoteAccessStateView = {
  ...remoteView,
  status: 'on',
  runningTunnel: { kind: 'tailcat' },
  restartRequired: true,
};

it('saves the running method while on without a restart', async () => {
  const onRestart = vi.fn();
  const page = await openSwitch(true, unapplied, onRestart);
  await click(page, 'remote-switch-tailcat');
  await click(page, 'remote-switch-save');
  expect(settingsWrites).toEqual([{ tunnel: { kind: 'tailcat' } }]);
  expect(onRestart).not.toHaveBeenCalled();
});

it('offers Restart to apply for a saved method that is not running yet', async () => {
  const onRestart = vi.fn();
  const page = await openSwitch(true, unapplied, onRestart);
  const apply = page.querySelector<HTMLButtonElement>('[data-testid="remote-switch-apply"]')!;
  expect(apply.textContent).toBe('Restart to apply');
  await act(async () => apply.click());
  expect(onRestart).toHaveBeenCalledOnce();
  expect(settingsWrites).toEqual([]);
  const settingsPage = await render(<BoundTunnelSettings />, unapplied);
  expect(settingsPage.querySelector('[data-testid="remote-tunnel-restart-warning"]')!.textContent).toContain(
    'pair again',
  );
});

it('names the running method first, then the saved one', () => {
  expect(activeTunnel(unapplied)).toEqual({ kind: 'tailcat' });
  expect(activeTunnel(remoteView)).toEqual({ kind: 'quick' });
});

it('stashes only an edited draft, measured against where it started', () => {
  expect(rememberDraft({}, named, named)).toEqual({});
  const edited = { ...named, hostname: 'b.example.com' };
  expect(rememberDraft({}, edited, named)).toEqual({ named: { draft: edited, base: named } });
  // Reverting an edit drops the stale entry.
  expect(rememberDraft({ named: { draft: edited, base: named } }, named, named)).toEqual({});
  expect(rememberDraft({}, { kind: 'quick' }, undefined)).toEqual({});
});

it('saves only stashed drafts with a valid hostname, trimmed', () => {
  expect(
    editedProfiles({
      named: { draft: { kind: 'named', hostname: ' po.example.com ', tokenFile: '' }, base: undefined },
      tailscale: { draft: { kind: 'tailscale', hostname: '' }, base: undefined },
    }),
  ).toEqual({ named: { kind: 'named', hostname: 'po.example.com' } });
});
