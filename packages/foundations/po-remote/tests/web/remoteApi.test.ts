import { translateMessage } from '@agimon-ai/po-core/locale';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  approvePairing,
  denyPairing,
  disableRemoteAccess,
  enableRemoteAccess,
  fetchRemoteState,
  mintPairingCode,
  revokeDevice,
  saveRemoteSettings,
} from '../../src/extensions/(frontend)/_lib/remoteApi';
import {
  remoteFailureMessage,
  remoteSummaryText,
  transportLabel,
  tunnelFailureMessage,
} from '../../src/extensions/(frontend)/_lib/remoteSummary';
import type { RemoteAccessStateView, TunnelConfig } from '../../src/types/remoteAccess';

const original = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = original;
});

function answers(body: unknown, status = 200): string[] {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return calls;
}

const STATE = { state: { status: 'on', devices: [], pending: [], settings: {} } };

describe('remoteApi', () => {
  it('reads the state', async () => {
    const calls = answers(STATE);
    await expect(fetchRemoteState()).resolves.toEqual(STATE);
    expect(calls).toEqual(['GET /api/remote']);
  });

  it('names the routes for each control action', async () => {
    const calls = answers(STATE);
    await enableRemoteAccess();
    await disableRemoteAccess();
    await approvePairing('req 1');
    await denyPairing('req 1');
    await revokeDevice('dev/1');
    expect(calls).toEqual([
      'POST /api/remote/enable',
      'POST /api/remote/disable',
      // Ids are escaped, so one carrying a slash cannot reach another route.
      'POST /api/remote/pairing/req%201/approve',
      'POST /api/remote/pairing/req%201/deny',
      'DELETE /api/remote/devices/dev%2F1',
    ]);
  });

  it('reads a minted QR token and manual pairing code', async () => {
    answers({
      code: 'abc',
      manualCode: '12345678',
      pairUrl: 'https://x/pair#c=abc',
      expiresAt: '2026-01-01T00:00:00.000Z',
      publicKey: 'A'.repeat(90),
      fingerprint: 'f'.repeat(64),
      revision: 7,
    });
    await expect(mintPairingCode()).resolves.toMatchObject({ code: 'abc', manualCode: '12345678' });
  });

  it('sends only the settings it was given', async () => {
    let sent = '';
    globalThis.fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      sent = typeof init?.body === 'string' ? init.body : '';
      return new Response(JSON.stringify({ settings: { autoCloseEnabled: false } }));
    }) as unknown as typeof fetch;
    await saveRemoteSettings({ autoCloseEnabled: false });
    expect(JSON.parse(sent)).toEqual({ autoCloseEnabled: false });
  });

  it('turns a refusal into an error the dialog can render', async () => {
    answers({ error: 'Remote access is not on.' }, 409);
    await expect(mintPairingCode()).resolves.toEqual({ error: 'Remote access is not on.' });
  });

  it('names the status when the body carries no error', async () => {
    answers({ nothing: true }, 500);
    await expect(fetchRemoteState()).resolves.toEqual({ error: 'The hub answered 500.' });
  });

  it('reports an unreachable hub rather than throwing', async () => {
    // One shape for every failure, so the dialog has a single branch to render.
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(fetchRemoteState()).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });

  it('treats a 200 that is missing the field as a failure', async () => {
    answers({ notTheState: true });
    await expect(fetchRemoteState()).resolves.toEqual({ error: 'The hub answered 200.' });
  });
});

it('translates known relay messages and shows anything else as it came', () => {
  for (const locale of ['en', 'zh-CN', 'en']) {
    const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      translateMessage(
        { 'zh-CN': { 'remote.error.relay.unreachable': '无法连接 Po Cloud。请检查地址后重试。' } },
        locale,
        key,
        fallback,
        vars,
      );
    expect(remoteFailureMessage('Po Cloud could not be reached. Check the address and try again.', t)).toBe(
      locale === 'zh-CN'
        ? '无法连接 Po Cloud。请检查地址后重试。'
        : 'Po Cloud could not be reached. Check the address and try again.',
    );
    // No English prefix matching: a raw process message passes through untouched.
    expect(remoteFailureMessage('cloudflared could not be started. ENOENT /private/bin', t)).toBe(
      'cloudflared could not be started. ENOENT /private/bin',
    );
  }
});

const TAILCAT_URL = 'https://pair.example/#tc=synthetic-dial&tk=synthetic-token';

function remote(
  tunnel: TunnelConfig,
  patch: Partial<RemoteAccessStateView> = {},
  transport: RemoteAccessStateView['transport'] = 'tunnel',
): RemoteAccessStateView {
  return {
    status: 'on',
    transport,
    devices: [],
    pending: [],
    settings: { tunnel } as RemoteAccessStateView['settings'],
    ...patch,
  } as RemoteAccessStateView;
}

it('names every connection method truthfully and never prints a Tailcat address', () => {
  expect(transportLabel(remote({ kind: 'quick' }))).toBe('Quick tunnel \u00b7 Public temporary address');
  expect(transportLabel(remote({ kind: 'named', hostname: 'po.example.com' }))).toBe(
    'Named tunnel \u00b7 po.example.com',
  );
  expect(transportLabel(remote({ kind: 'tailscale', hostname: 'mac.tail1.ts.net' }))).toBe(
    'Tailscale Serve \u00b7 Private to your tailnet (mac.tail1.ts.net)',
  );
  expect(transportLabel(remote({ kind: 'tailcat' }))).toBe('Tailcat \u00b7 Private, Po app only');
  expect(transportLabel(remote({ kind: 'quick' }, {}, 'lan'))).toBe(
    'Local network (HTTPS) \u00b7 Private to this network',
  );
  expect(transportLabel(remote({ kind: 'quick' }, {}, 'relay'))).toBe('Po Cloud \u00b7 Private relay');

  const tailcat = remoteSummaryText(remote({ kind: 'tailcat' }, { publicUrl: TAILCAT_URL }));
  expect(tailcat).toBe('On \u00b7 Tailcat');
  expect(tailcat).not.toContain('synthetic');
  expect(
    remoteSummaryText(remote({ kind: 'named', hostname: 'po.example.com' }, { publicUrl: 'https://po.example.com' })),
  ).toBe('On \u00b7 Named tunnel \u00b7 po.example.com');
});

it('explains failures from the typed reason, not the host text', () => {
  const failed = (tunnel: TunnelConfig, failure: RemoteAccessStateView['failure']) =>
    tunnelFailureMessage(remote(tunnel, { status: 'failed', failure, error: 'host wording that may change' }));
  expect(failed({ kind: 'quick' }, 'not_installed')).toBe(
    'Install cloudflared (brew install cloudflared), then choose Check again.',
  );
  expect(failed({ kind: 'named', hostname: 'po.example.com' }, 'not_installed')).toBe(
    'Install cloudflared (brew install cloudflared), then choose Check again.',
  );
  expect(failed({ kind: 'tailcat' }, 'not_installed')).toBe(
    'Tailcat is not bundled in this install. Choose another connection method.',
  );
  expect(failed({ kind: 'tailscale', hostname: 'mac.tail1.ts.net' }, 'timeout')).toContain('Tailscale Serve');
  for (const failure of ['spawn_failed', 'timeout', 'self_test_failed', 'exited'] as const)
    expect(failed({ kind: 'quick' }, failure)).not.toContain('host wording');
  // Without a typed reason the host's message is all there is.
  expect(tunnelFailureMessage(remote({ kind: 'quick' }, { status: 'failed', error: 'provider error' }))).toBe(
    'provider error',
  );
});
