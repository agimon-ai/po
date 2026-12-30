import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createDevProxyTarget,
  deleteDevProxyTarget,
  devProxyStore,
  resetDevProxyStore,
} from '../../src/extensions/(frontend)/_lib/devProxyStore';
import {
  advanceRelaySetup,
  approveDevice,
  changeRemoteConnection,
  closeRemoteDialog,
  editRelayAddress,
  newPairingCode,
  openRemoteDialog,
  pairRemoteConnection,
  refreshRelaySetup,
  remoteAccessStore,
  refreshRemoteState,
  restartTunnel,
  showRemoteOptions,
  turnRemoteAccessOff,
  turnRemoteAccessOn,
  updateRemoteSettings,
  watchStaleRefresh,
} from '../../src/extensions/(frontend)/_lib/remoteAccessStore';
import { uiStateFor, resetUiState } from '../../src/extensions/(frontend)/_lib/uiState';
import { TunnelSettings } from '../../src/extensions/(frontend)/setting/_components/TunnelSettings';
import type { RemoteAccessStateView, TunnelConfig } from '../../src/types/remoteAccess';

const originalFetch = globalThis.fetch;

const SETTINGS = {
  autoCloseEnabled: false,
  autoCloseMinutes: 60,
  sessionExpiryEnabled: false,
  idleMinutes: 30,
  absoluteHours: 12,
  tunnel: { kind: 'quick' as const },
};
const PAIRING_TRUST = { publicKey: 'A'.repeat(90), fingerprint: 'f'.repeat(64), revision: 1 };

function view(overrides: Partial<RemoteAccessStateView> = {}): RemoteAccessStateView {
  return {
    status: 'off',
    transport: 'tunnel',
    devices: [],
    pending: [],
    trustedDevices: [],
    settings: SETTINGS,
    ...overrides,
  };
}

function seedView(seeded: RemoteAccessStateView): void {
  remoteAccessStore.setState((state) => ({ ...state, view: seeded }));
}

/** Answers each route by the first fragment of its path that matters. */
function routes(table: Record<string, unknown>, status = 200): void {
  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    const key = Object.keys(table).find((candidate) => url.includes(candidate));
    if (key === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(table[key]), { status });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  remoteAccessStore.setState(() => ({ step: 'closed', busy: false }));
  resetUiState();
  resetDevProxyStore();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('the dialog', () => {
  it('opens on its options and reads the state', async () => {
    routes({ '/api/remote': { state: view({ status: 'on' }) } });
    openRemoteDialog();
    expect(remoteAccessStore.state.step).toBe('options');
    await vi.waitFor(() => {
      expect(remoteAccessStore.state.view?.status).toBe('on');
    });
  });

  it('closes without cancelling a code, so a mid-scan phone is not stranded', () => {
    remoteAccessStore.setState((state) => ({
      ...state,
      step: 'pairing',
      pairUrl: 'https://x/pair#c=a',
      pairCode: '12345678',
    }));
    closeRemoteDialog();
    expect(remoteAccessStore.state.step).toBe('closed');
    expect(remoteAccessStore.state.pairUrl).toBe('https://x/pair#c=a');
    expect(remoteAccessStore.state.pairCode).toBe('12345678');
  });

  it('goes back to the options panel', () => {
    remoteAccessStore.setState((state) => ({ ...state, step: 'pairing' }));
    showRemoteOptions();
    expect(remoteAccessStore.state.step).toBe('options');
  });
});

describe('turning it on', () => {
  it('lands on the code, which is what the user came for', async () => {
    routes({
      '/api/remote/enable': { state: view({ status: 'on' }) },
      '/api/remote/codes': {
        code: 'a',
        manualCode: '12345678',
        pairUrl: 'https://x/pair#c=a',
        expiresAt: 'now',
        ...PAIRING_TRUST,
      },
      '/api/remote/passkeys': { support: { supported: false, reason: 'quick tunnel' }, credentials: [] },
    });
    await turnRemoteAccessOn();
    expect(remoteAccessStore.state.step).toBe('pairing');
    expect(remoteAccessStore.state.pairUrl).toBe('https://x/pair#c=a');
    expect(remoteAccessStore.state.pairCode).toBe('12345678');
    expect(remoteAccessStore.state.busy).toBe(false);
  });

  it('stays on the options and shows why when the tunnel refuses', async () => {
    routes({ '/api/remote/enable': { error: 'cloudflared is not installed.' } }, 502);
    await turnRemoteAccessOn();
    expect(remoteAccessStore.state.step).toBe('closed');
    expect(remoteAccessStore.state.error).toContain('not installed');
    expect(remoteAccessStore.state.busy).toBe(false);
  });
});

describe('the private relay', () => {
  const origin = 'https://private.example.test';
  const userCode = 'WXYZ2345';
  const approvalUrl = `${origin}/api/owner/device?user_code=${userCode}`;

  it('preserves the chosen origin, waits for member approval and mints only after admission', async () => {
    const calls: string[] = [];
    let approved = false;
    let admitted = false;
    globalThis.fetch = vi.fn(async (input, init) => {
      if (typeof input !== 'string') throw new Error('Expected a relative path');
      calls.push(input);
      if (input.startsWith('/api/remote/relay/')) expect(new Headers(init?.headers).get('x-po-csrf')).toBe('1');
      switch (input) {
        case '/api/remote':
          return Response.json({ state: view() });
        case '/api/remote/relay/state':
          return Response.json({ linked: false });
        case '/api/remote/relay/start':
          expect(init?.body).toBe(JSON.stringify({ origin }));
          return Response.json({ url: approvalUrl, userCode, expiresAt: Date.now() + 60_000 });
        case '/api/remote/relay/finish':
          return Response.json({ status: approved ? 'linked' : 'pending' });
        case '/api/remote/relay/enable':
          return admitted
            ? Response.json({ state: view({ status: 'on' }) })
            : Response.json({ error: 'Po Cloud refused this computer.' }, { status: 502 });
        case '/api/remote/codes':
          return Response.json({
            code: 'a',
            manualCode: '12345678',
            pairUrl: `${origin}/pair#c=a`,
            expiresAt: 'now',
            ...PAIRING_TRUST,
          });
        default:
          throw new Error(`Unexpected request: ${input}`);
      }
    });
    openRemoteDialog();
    await vi.waitFor(() => expect(remoteAccessStore.state.route).toBe('relay'));
    editRelayAddress(origin);
    await advanceRelaySetup();
    expect(remoteAccessStore.state.relay?.approval).toMatchObject({ url: approvalUrl, userCode });
    await advanceRelaySetup();
    expect(calls).not.toContain('/api/remote/relay/enable');
    expect(remoteAccessStore.state.relay?.approval?.url).toBe(approvalUrl);
    approved = true;
    await advanceRelaySetup();
    expect(calls).not.toContain('/api/remote/relay/enable');
    expect(remoteAccessStore.state.relay?.linkedOrigin).toBe(origin);
    expect(remoteAccessStore.state.relay?.approval).toBeUndefined();
    await advanceRelaySetup();
    expect(remoteAccessStore.state.error).toBe('Po Cloud refused this computer.');
    expect(remoteAccessStore.state.relay?.linkedOrigin).toBe(origin);
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
    expect(calls).not.toContain('/api/remote/codes');
    admitted = true;
    await advanceRelaySetup();
    expect(calls.at(-1)).toBe('/api/remote/relay/enable');
    expect(calls).not.toContain('/api/remote/enable');
    expect(calls).not.toContain('/api/remote/codes');
    expect(remoteAccessStore.state.relay?.active).toBe(true);
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
  });

  it('rejects an approval address on another origin without losing the draft', async () => {
    routes({
      '/api/remote/relay/state': { linked: false },
      '/api/remote/relay/start': {
        url: approvalUrl.replace(origin, 'https://wrong.example.test'),
        userCode,
        expiresAt: Date.now() + 60_000,
      },
      '/api/remote': { state: view() },
    });
    openRemoteDialog();
    await vi.waitFor(() => expect(remoteAccessStore.state.route).toBe('relay'));
    editRelayAddress(origin);
    await advanceRelaySetup();
    expect(remoteAccessStore.state.relay?.address).toBe(origin);
    expect(remoteAccessStore.state.relay?.approval).toBeUndefined();
    expect(remoteAccessStore.state.error).toBeDefined();
  });

  it('rejects an approval address that does not carry the code the computer will show', async () => {
    routes({
      '/api/remote/relay/state': { linked: false },
      '/api/remote/relay/start': { url: approvalUrl, userCode: 'OTHER234', expiresAt: Date.now() + 60_000 },
      '/api/remote': { state: view() },
    });
    openRemoteDialog();
    await vi.waitFor(() => expect(remoteAccessStore.state.route).toBe('relay'));
    editRelayAddress(origin);
    await advanceRelaySetup();
    expect(remoteAccessStore.state.relay?.approval).toBeUndefined();
    expect(remoteAccessStore.state.error).toBeDefined();
  });
});

describe('independent connections', () => {
  it('keeps the saved link identity separate from an unavailable relay after restart', async () => {
    const link = { origin: 'https://cloud.example.test', org: 'org-1', host: 'host-1', subject: 'user-1' };
    routes({
      '/api/remote/relay/state': { ...link, linked: true, restoreFailed: true, independent: true, state: view() },
    });
    await refreshRelaySetup();
    expect(remoteAccessStore.state.relay).toMatchObject({ link, restoreFailed: true, active: false });
  });

  it('retires new relay QR codes but retains approval handling and independent connection controls', async () => {
    let relayOn = true;
    const relayAddress = 'https://cloud.example.test';
    const pending = { id: 'relay-request', userAgent: 'Po app', edgeIp: 'unknown', createdAt: 'now' };
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      calls.push(path);
      if (path.startsWith('/api/remote/relay/')) expect(new Headers(init?.headers).get('x-po-csrf')).toBe('1');
      switch (path) {
        case '/api/remote/relay/state':
          return Response.json({
            linked: true,
            origin: relayAddress,
            independent: true,
            ...(relayOn ? { active: relayAddress } : {}),
            state: view({ status: relayOn ? 'on' : 'off' }),
          });
        case '/api/remote':
          return Response.json({ state: view({ status: 'on' }) });
        case '/api/remote/relay/pairing/relay-request/approve':
          return Response.json({ state: view({ status: 'on' }) });
        case '/api/remote/relay/disable':
          relayOn = false;
          return Response.json({ state: view() });
        default:
          return Response.json({ error: `Unexpected request: ${path}` }, { status: 404 });
      }
    });
    openRemoteDialog();
    await vi.waitFor(() => {
      expect(remoteAccessStore.state.view?.status).toBe('on');
      expect(remoteAccessStore.state.relayView?.status).toBe('on');
    });
    await pairRemoteConnection('relay');
    await newPairingCode('relay');
    expect(calls).not.toContain('/api/remote/relay/codes');
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
    await approveDevice(pending.id, 'relay');
    await changeRemoteConnection('relay', false);
    expect(remoteAccessStore.state.relayView?.status).toBe('off');
    expect(remoteAccessStore.state.view?.status).toBe('on');
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
    expect(calls).toContain('/api/remote/relay/pairing/relay-request/approve');
    expect(calls).not.toContain('/api/remote/codes');
    expect(calls).not.toContain('/api/remote/disable');
  });

  it('loads an active relay while the dialog is closed without turning anything on', async () => {
    const origin = 'https://cloud.example.test';
    routes({
      '/api/remote/relay/state': {
        linked: true,
        origin,
        active: origin,
        independent: true,
        state: view({ status: 'on' }),
      },
    });
    await refreshRelaySetup();
    expect(remoteAccessStore.state.step).toBe('closed');
    expect(remoteAccessStore.state.relayView?.status).toBe('on');
    expect(globalThis.fetch).toHaveBeenCalledExactlyOnceWith('/api/remote/relay/state', {
      headers: expect.any(Object),
    });
  });
});
describe('turning it off', () => {
  it('returns to the options and forgets the code', async () => {
    remoteAccessStore.setState((state) => ({
      ...state,
      step: 'pairing',
      pairUrl: 'https://x/pair#c=a',
      pairCode: '12345678',
    }));
    routes({ '/api/remote/disable': { state: view() } });
    await turnRemoteAccessOff();
    expect(remoteAccessStore.state.step).toBe('options');
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
    expect(remoteAccessStore.state.pairCode).toBeUndefined();
  });
});

describe('the pairing code', () => {
  it.each([
    ['claimed', 4, 'claimed'],
    ['active', 5, 'replaced'],
    ['claimed', 5, 'replaced'],
    ['expired', 4, 'expired'],
    ['invalidated', 4, 'invalidated'],
  ] as const)('retires both credentials on %s generation %i', async (invitationState, invitationGeneration, ended) => {
    const active = view({ status: 'on', invitationGeneration: 4, invitationState: 'active' });
    routes({
      '/api/remote/codes': {
        ...PAIRING_TRUST,
        code: 'b',
        manualCode: '23456789',
        pairUrl: 'https://x/pair#c=b',
        expiresAt: 'now',
        transport: 'tunnel',
        invitationGeneration: 4,
      },
    });
    await newPairingCode();
    expect(remoteAccessStore.state.pairInvitation).toEqual({ generation: 4, transport: 'tunnel' });
    for (const state of [
      { ...active, transport: 'lan', invitationGeneration: 6 },
      { ...active, invitationGeneration: 3, invitationState: 'claimed' },
      active,
    ]) {
      routes({ '/api/remote': { state } });
      await refreshRemoteState();
      expect(remoteAccessStore.state.pairCode).toBe('23456789');
    }
    routes({ '/api/remote': { state: { ...active, invitationState, invitationGeneration } } });
    await refreshRemoteState();
    expect(remoteAccessStore.state.pairEnded).toBe(ended);
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
    expect(remoteAccessStore.state.pairCode).toBeUndefined();
    expect(remoteAccessStore.state.pairExpiresAt).toBeUndefined();
  });
  it('shows the code when pairing another device from the options', async () => {
    remoteAccessStore.setState((state) => ({ ...state, step: 'options' }));
    routes({
      '/api/remote/codes': {
        code: 'b',
        manualCode: '23456789',
        pairUrl: 'https://x/pair#c=b',
        expiresAt: 'now',
        ...PAIRING_TRUST,
      },
    });
    await newPairingCode();
    expect(remoteAccessStore.state.step).toBe('pairing');
    expect(remoteAccessStore.state.pairCode).toBe('23456789');
  });
  it('clears a stale URL when a new code cannot be minted', async () => {
    remoteAccessStore.setState((state) => ({
      ...state,
      pairUrl: 'https://x/pair#c=old',
      pairCode: '87654321',
    }));
    routes({ '/api/remote/codes': { error: 'Remote access is not on.' } }, 409);
    await newPairingCode();
    expect(remoteAccessStore.state.pairUrl).toBeUndefined();
    expect(remoteAccessStore.state.pairCode).toBeUndefined();
    expect(remoteAccessStore.state.error).toContain('not on');
  });
});

describe('settings', () => {
  it('preserves an unsaved tunnel when a refresh supplies an equal object after remount', () => {
    const source: TunnelConfig = { kind: 'quick' };
    const draft: TunnelConfig = { kind: 'named', hostname: 'draft.example.com' };
    uiStateFor('tunnel/source', source);
    uiStateFor('tunnel/draft', draft);
    const markup = renderToStaticMarkup(createElement(TunnelSettings, { tunnel: { ...source } }));
    expect(markup).toContain('value="draft.example.com"');
    expect(uiStateFor('tunnel/draft', source).state).toBe(draft);
  });

  it('serializes autosaves without replacing a newer draft with an earlier acknowledgement', async () => {
    seedView(view());
    const replies: ((value: Response) => void)[] = [];
    globalThis.fetch = vi.fn((input) =>
      String(input).endsWith('/settings')
        ? new Promise<Response>((resolve) => replies.push(resolve))
        : Promise.resolve(Response.json({ state: view({ status: 'on', settings: { ...SETTINGS, idleMinutes: 4 } }) })),
    );
    const first = updateRemoteSettings({ idleMinutes: 4 });
    const second = updateRemoteSettings({ idleMinutes: 45 });
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(remoteAccessStore.state.view?.settings.idleMinutes).toBe(45);
    await refreshRemoteState();
    expect(remoteAccessStore.state.view?.status).toBe('on');
    expect(remoteAccessStore.state.view?.settings.idleMinutes).toBe(45);
    replies[0]!(Response.json({ settings: { ...SETTINGS, idleMinutes: 4 } }));
    await expect(first).resolves.toBe(true);
    expect(remoteAccessStore.state.view?.settings.idleMinutes).toBe(45);
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    replies[1]!(Response.json({ settings: { ...SETTINGS, idleMinutes: 45 } }));
    await expect(second).resolves.toBe(true);
    expect(remoteAccessStore.state.view?.settings.idleMinutes).toBe(45);
  });

  it('admits only one dev proxy mutation while a request is pending', async () => {
    let respond!: (response: Response) => void;
    globalThis.fetch = vi.fn((_input, init) =>
      init?.method === 'POST'
        ? new Promise<Response>((resolve) => {
            respond = resolve;
          })
        : Promise.resolve(Response.json({ targets: [{ name: 'site', port: 3000 }], canRegister: true })),
    );
    const pending = createDevProxyTarget('site', 3000);
    await expect(createDevProxyTarget('site', 3000)).resolves.toBe(false);
    await deleteDevProxyTarget('site');
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(devProxyStore.state.busy).toBe(true);
    respond(Response.json({ target: { name: 'site', port: 3000 } }));
    await expect(pending).resolves.toBe(true);
    expect(devProxyStore.state.busy).toBe(false);
    expect(devProxyStore.state.targets).toHaveLength(1);
  });
  it('keeps dev proxy deletion admitted until the refreshed list arrives', async () => {
    let refresh!: (response: Response) => void;
    globalThis.fetch = vi.fn((_input, init) =>
      init?.method === 'DELETE'
        ? Promise.resolve(new Response(null, { status: 204 }))
        : new Promise<Response>((resolve) => {
            refresh = resolve;
          }),
    );
    const pending = deleteDevProxyTarget('site');
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
    expect(devProxyStore.state.busy).toBe(true);
    await expect(createDevProxyTarget('site', 3000)).resolves.toBe(false);
    await deleteDevProxyTarget('site');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    refresh(Response.json({ targets: [], canRegister: true }));
    await pending;
    expect(devProxyStore.state.busy).toBe(false);
  });

  it('does not erase a refused dev proxy deletion with a successful refresh', async () => {
    globalThis.fetch = vi.fn(async (_input, init) =>
      init?.method === 'DELETE'
        ? Response.json({ error: 'Delete refused.' }, { status: 403 })
        : Response.json({ targets: [], canRegister: true }),
    );
    await deleteDevProxyTarget('site');
    expect(devProxyStore.state.error).toBe('Delete refused.');
    expect(devProxyStore.state.busy).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('applies a toggle before the round trip, then takes what the hub stored', async () => {
    // Optimistic so a switch does not lag the network, reconciled so a clamped
    // value is what ends up on screen.
    seedView(view({ status: 'on' }));
    routes({ '/api/remote/settings': { settings: { ...SETTINGS, idleMinutes: 1440 } } });
    const pending = updateRemoteSettings({ idleMinutes: 99_999 });
    expect(remoteAccessStore.state.view?.settings.idleMinutes).toBe(99_999);
    await pending;
    expect(remoteAccessStore.state.view?.settings.idleMinutes).toBe(1440);
  });

  it('re-reads the state when the save is refused', async () => {
    seedView(view({ status: 'on' }));
    let reads = 0;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      if (String(input).endsWith('/settings')) return new Response('{"error":"nope"}', { status: 400 });
      reads += 1;
      return new Response(JSON.stringify({ state: view({ status: 'on' }) }));
    }) as unknown as typeof fetch;

    await updateRemoteSettings({ idleMinutes: 45 });
    expect(remoteAccessStore.state.error).toBe('nope');
    await vi.waitFor(() => {
      expect(reads).toBe(1);
    });
  });
});

describe('status reads', () => {
  it('re-reads once after an answer dropped during an action, and the relay read keeps the dialog', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown) => {
      calls.push(String(input));
      return String(input).endsWith('/relay/state')
        ? Response.json({ linked: false })
        : Response.json({ state: view({ status: 'on' }) });
    }) as unknown as typeof fetch;
    const stop = watchStaleRefresh();
    remoteAccessStore.setState((state) => ({ ...state, step: 'options', busy: true }));
    await refreshRemoteState();
    expect(remoteAccessStore.state.view).toBeUndefined();
    expect(remoteAccessStore.state.stale).toBe(true);
    remoteAccessStore.setState((state) => ({ ...state, busy: false }));
    await vi.waitFor(() => expect(remoteAccessStore.state.view?.status).toBe('on'));
    await vi.waitFor(() => expect(remoteAccessStore.state.relay?.address).toBeDefined());
    expect(calls.filter((call) => call === '/api/remote')).toHaveLength(2);
    expect(calls.filter((call) => call.endsWith('/relay/state'))).toHaveLength(1);
    expect(remoteAccessStore.state.step).toBe('options');
    expect(remoteAccessStore.state.stale).toBe(false);
    stop();
  });

  it('keeps the newer view when the older answer arrives last', async () => {
    const replies: ((value: Response) => void)[] = [];
    globalThis.fetch = vi.fn(() => new Promise<Response>((resolve) => replies.push(resolve)));
    const older = refreshRemoteState();
    const newer = refreshRemoteState();
    replies[1]!(Response.json({ state: view({ status: 'on' }) }));
    await newer;
    replies[0]!(Response.json({ state: view({ status: 'off' }) }));
    await older;
    expect(remoteAccessStore.state.view?.status).toBe('on');
  });

  it('clears a load error only on a successful state read, not on a relay read', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ error: 'Hub unreachable.' }, { status: 502 }));
    await refreshRemoteState();
    expect(remoteAccessStore.state.loadError).toBe('Hub unreachable.');
    routes({ '/api/remote/relay/state': { linked: false } });
    await refreshRelaySetup(true);
    expect(remoteAccessStore.state.loadError).toBe('Hub unreachable.');
    routes({ '/api/remote': { state: view() } });
    await refreshRemoteState();
    expect(remoteAccessStore.state.loadError).toBeUndefined();
  });

  it('starts nothing when the restart could not stop the tunnel', async () => {
    remoteAccessStore.setState((state) => ({ ...state, independent: true }));
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown) => {
      calls.push(String(input));
      return String(input).endsWith('/disable')
        ? Response.json({ error: 'Stop failed.' }, { status: 500 })
        : Response.json({ state: view({ status: 'on' }) });
    }) as unknown as typeof fetch;
    await restartTunnel();
    expect(calls.some((call) => call.endsWith('/disable'))).toBe(true);
    expect(calls.some((call) => call.endsWith('/enable'))).toBe(false);
    expect(remoteAccessStore.state.connectionError?.tunnel).toBe('Stop failed.');
  });
});
