// @vitest-environment jsdom
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import vietnamese from '../../locales/vi.json';
import chinese from '../../locales/zh-CN.json';
import { PAIRING_REQUEST_TTL_MS as CONTRACT_TTL } from '../../src/exports/remoteContract';
import { PairingApprovalDialog } from '../../src/extensions/(frontend)/_components/PairingApprovalDialog';
import { remoteView } from '../../src/extensions/(frontend)/_components/Remote.fixture';
import { RemoteAccessPairing } from '../../src/extensions/(frontend)/_components/RemoteAccessPairing';
import { RemoteConnectionsDialog } from '../../src/extensions/(frontend)/_components/RemoteConnectionsDialog';
import { mockStoryRequests } from '../../src/extensions/(frontend)/_components/Story.fixture';
import {
  refreshRemoteState,
  type RemoteAccessState,
  remoteAccessStore,
} from '../../src/extensions/(frontend)/_lib/remoteAccessStore';
import { PAIRING_REQUEST_TTL_MS, type RemoteAccessStateView } from '../../src/types/remoteAccess';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('reads the approval window from the shared contract', () => {
  expect(PAIRING_REQUEST_TTL_MS).toBe(CONTRACT_TTL);
});
const TAILCAT_URL = 'https://example.invalid/pair#c=story&tc=synthetic-dial&tk=synthetic-key';
const request = {
  id: 'r1',
  userAgent: 'Test phone',
  edgeIp: '192.0.2.10',
  createdAt: '2026-09-01T10:00:00.000Z',
  expiresAt: new Date(Date.now() + CONTRACT_TTL).toISOString(),
};
const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
    resetLocaleForTests();
  });
  document.body.replaceChildren();
});

function on(tunnel: RemoteAccessStateView['settings']['tunnel'], patch: Partial<RemoteAccessStateView> = {}) {
  return {
    ...remoteView,
    status: 'on',
    settings: { ...remoteView.settings, tunnel },
    ...patch,
  } as RemoteAccessStateView;
}

async function render(node: ReactNode, state: Partial<RemoteAccessState>): Promise<HTMLElement> {
  // One tree at a time: dialogs portal into document.body, so a leftover tree would leak into the next check.
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  remoteAccessStore.setState(() => ({
    step: 'pairing',
    busy: false,
    pairUrl: TAILCAT_URL,
    pairCode: 'CODE',
    pairFingerprint: '0123456789abcdef',
    pairRevision: 1,
    ...state,
  }));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(node));
  return container;
}

it('opens on the Po app and offers the browser second', async () => {
  const page = await render(<RemoteAccessPairing />, { view: on({ kind: 'quick' }) });
  const tabs = [...page.querySelectorAll('[data-testid^="remote-pair-target-"]')].map((tab) =>
    tab.getAttribute('data-testid'),
  );
  expect(tabs).toEqual(['remote-pair-target-native', 'remote-pair-target-web']);
  expect(page.querySelector('[data-testid="remote-pair-target-native"]')?.getAttribute('data-state')).toBe('active');
});

it('drops the browser tab for app-only routes', async () => {
  for (const view of [on({ kind: 'tailcat' }), on({ kind: 'quick' }, { transport: 'lan' })]) {
    const page = await render(<RemoteAccessPairing />, { view, pairTarget: 'web' });
    expect(page.querySelector('[data-testid="remote-pair-target-web"]')).toBeNull();
    expect(page.querySelector('[data-testid="remote-pair-code"]')).toBeNull();
  }
});

it('never prints the Tailcat pairing link and copies it without echoing it', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.assign(navigator, { clipboard: { writeText } });
  const log = vi.spyOn(console, 'log');
  const page = await render(<RemoteAccessPairing />, { view: on({ kind: 'tailcat' }) });
  expect(page.querySelector('[data-testid="remote-pair-url"]')).toBeNull();
  expect(page.textContent).not.toContain('synthetic');
  expect(page.querySelector('[data-testid="remote-pair-secret-note"]')).not.toBeNull();
  await act(async () => page.querySelector<HTMLElement>('[data-testid="remote-pair-copy-link"] button')!.click());
  expect(writeText).toHaveBeenCalledWith(TAILCAT_URL);
  expect(page.textContent).not.toContain('synthetic');
  expect(log.mock.calls.flat().join(' ')).not.toContain('synthetic');
  log.mockRestore();
});

it('removes the QR, manual code and copyable link together when a refresh reports a claim', async () => {
  const view = on({ kind: 'quick' }, { invitationGeneration: 7, invitationState: 'active' });
  const page = await render(<RemoteAccessPairing />, {
    view,
    pairTarget: 'web',
    pairInvitation: { generation: 7, transport: 'tunnel' },
    pairUrl: 'https://example.invalid/pair#story-only',
  });
  const credentials =
    '[aria-label="Scan to pair this device"], [data-testid="remote-pair-code"], [data-testid="remote-pair-url"]';
  expect(page.querySelectorAll(credentials)).toHaveLength(3);
  mockStoryRequests({ 'GET /api/remote': { state: { ...view, invitationState: 'claimed' } } });
  try {
    await act(async () => refreshRemoteState());
    expect(page.querySelectorAll(credentials)).toHaveLength(0);
  } finally {
    mockStoryRequests();
  }
});

it('hides all credentials when a newer invitation arrives', async () => {
  const view = on({ kind: 'quick' }, { invitationGeneration: 7, invitationState: 'active' });
  const page = await render(<RemoteAccessPairing />, {
    view,
    pairTarget: 'web',
    pairInvitation: { generation: 7, transport: 'tunnel' },
  });
  mockStoryRequests({ 'GET /api/remote': { state: { ...view, invitationGeneration: 8 } } });
  try {
    await act(async () => refreshRemoteState());
    expect(page.textContent).toContain('Replaced by a newer code');
    expect(page.querySelector('svg[role="img"], code, [data-testid="remote-pair-copy-link"]')).toBeNull();
    expect(page.querySelector('[data-testid="remote-new-code"]')).not.toBeNull();
  } finally {
    mockStoryRequests();
  }
});

it('isolates browser credentials and stops the live countdown at expiry', async () => {
  vi.useFakeTimers();
  try {
    const page = await render(<RemoteAccessPairing />, {
      view: on({ kind: 'quick' }),
      pairExpiresAt: new Date(Date.now() + 120000).toISOString(),
      passkeys: { supported: true, count: 0, credentials: [] },
    });
    expect(page.textContent).toContain('Expires in 2:00');
    expect(page.querySelector('details')?.open).toBe(false);
    expect(page.querySelector('[data-testid="remote-add-passkey"], [data-testid="remote-pair-code"]')).toBeNull();
    await act(async () =>
      page
        .querySelector<HTMLElement>('[data-testid="remote-pair-target-web"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
    );
    expect(page.querySelector('[data-testid="remote-add-passkey"]')).not.toBeNull();
    expect(page.querySelector('[data-testid="remote-pair-code"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(119000));
    expect(page.textContent).toContain('Expires in 0:01');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(page.textContent).toContain('Code expired');
    expect(page.querySelector('svg[role="img"], code, [data-testid="remote-pair-copy-link"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('marks an expired code without minting a new one', async () => {
  const view = on({ kind: 'quick' });
  const live = await render(<RemoteAccessPairing />, {
    view,
    pairExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  expect(live.querySelector('[data-testid="remote-pair-expired"]')).toBeNull();
  const expired = await render(<RemoteAccessPairing />, {
    view,
    pairExpiresAt: new Date(Date.now() - 1).toISOString(),
  });
  expect(expired.querySelector('[data-testid="remote-pair-expired"]')?.textContent).toBe('Code expired');
  expect(expired.querySelector('[data-testid="remote-new-code"]')).not.toBeNull();
});

it('shows the edge address only for a Cloudflare request, decided per request', async () => {
  // The dialog portals to document.body, so read the whole page.
  const edge = (_page: HTMLElement) => document.body.textContent?.includes('The tunnel reported IP address') ?? false;
  expect(
    edge(
      await render(<PairingApprovalDialog />, {
        view: on({ kind: 'named', hostname: 'a.example' }, { pending: [request] }),
      }),
    ),
  ).toBe(true);
  expect(
    edge(
      await render(<PairingApprovalDialog />, {
        view: on({ kind: 'tailscale', hostname: 'a.ts.net' }, { pending: [request] }),
      }),
    ),
  ).toBe(false);
  // Dual mode: a relay request while a Cloudflare tunnel runs still says Po Cloud and hides the edge.
  const relay = await render(<PairingApprovalDialog />, {
    independent: true,
    view: on({ kind: 'quick' }),
    relayView: { ...on({ kind: 'quick' }), transport: 'relay', pending: [request] },
  });
  expect(edge(relay)).toBe(false);
  expect(document.body.textContent).toContain('pairing through Po Cloud');
  expect(document.querySelector('[data-testid="pairing-approval-expires"]')?.textContent).toMatch(/^Expires in /u);
});

it('polls only a focused pending relay approval and stops on unmount', async () => {
  vi.useFakeTimers();
  const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  const check = vi.fn();
  try {
    await render(
      <RemoteConnectionsDialog
        address="https://cloud.example.com"
        relayStatus="off"
        tunnelStatus="off"
        approvalUrl="https://cloud.example.com/approve"
        onAddressChange={vi.fn()}
        onRelayAdvance={check}
      />,
      {},
    );
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(check).not.toHaveBeenCalled();
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(check).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(check).toHaveBeenCalledTimes(2);
    await render(<div />, {});
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    focused.mockRestore();
    vi.useRealTimers();
  }
});

const verifiedRequest = {
  ...request,
  approvalRef: 'r1',
  transport: 'tunnel' as const,
  invitationGeneration: 7,
  commitmentBound: true,
  comparisonCode: 'X7KC',
  account: { issuer: 'https://cloud.example.com', org: 'studio', subject: 'person_7' },
  accountProofStatus: 'verified' as const,
};

it('requires a fresh bound request, reveals only verified identity and stops approval at expiry', async () => {
  vi.useFakeTimers();
  try {
    const approve = () => document.querySelector<HTMLButtonElement>('[data-testid="pairing-approve"]');
    for (const accountProofStatus of [
      'pending',
      'proof_retrying',
      'unavailable',
      'proof_failed',
      'not_required',
      'verified',
    ] as const) {
      await render(<PairingApprovalDialog />, {
        view: on(
          { kind: 'quick' },
          { pending: [{ ...verifiedRequest, accountProofStatus, approvalRemainingMs: 2000 }] },
        ),
      });
      expect(document.body.textContent?.includes('person_7')).toBe(accountProofStatus === 'verified');
      expect(document.activeElement?.tagName).not.toBe('SUMMARY');
      if (accountProofStatus === 'proof_failed') expect(approve()).toBeNull();
      else expect(approve()?.disabled).toBe(!['not_required', 'verified'].includes(accountProofStatus));
    }
    expect(document.body.textContent).toContain('Request r1 · Direct tunnel · Invitation 7');
    expect(document.body.textContent).toContain('X7KC');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(document.body.textContent).toContain('Expires in 0:01');
    const post = vi.spyOn(globalThis, 'fetch');
    try {
      vi.setSystemTime(Date.now() + 1500);
      await act(async () => approve()?.click());
      expect(post).not.toHaveBeenCalled();
      expect(approve()).toBeNull();
      expect(document.body.textContent).toContain('no longer pending');
    } finally {
      post.mockRestore();
    }
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a restored account distinct from live connections and pairs only through an active tunnel', async () => {
  const pair = vi.fn();
  const retry = vi.fn();
  const link = { origin: 'https://cloud.example.com', org: 'studio', host: 'computer_1', subject: 'person_7' };
  for (const tunnelStatus of ['off', 'on'] as const) {
    await render(
      <RemoteConnectionsDialog
        address={link.origin}
        linked
        link={link}
        restoreFailed
        relayStatus="off"
        tunnelStatus={tunnelStatus}
        onAddressChange={vi.fn()}
        onRelayAdvance={retry}
        onTunnelAdvance={pair}
      />,
      { view: on({ kind: 'quick' }, { status: tunnelStatus }) },
    );
    expect(document.body.textContent).toContain('Linked to Po Cloud');
    for (const value of Object.values(link)) expect(document.body.textContent).toContain(value);
    expect(document.body.textContent).toContain('Relay off');
    expect(document.body.textContent).not.toContain('Relay active');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('could not reconnect');
    expect(retry).not.toHaveBeenCalled();
    const button = [...document.querySelectorAll('button')].find((el) => el.textContent === 'Pair a phone');
    expect(button?.disabled).toBe(tunnelStatus === 'off');
    button?.click();
  }
  expect(pair).toHaveBeenCalledTimes(1);
});

it('shows verified account claims without inventing a match code for unbound requests', async () => {
  const pending = [{ ...verifiedRequest, commitmentBound: false, comparisonCode: undefined }];
  await render(<PairingApprovalDialog />, { view: on({ kind: 'quick' }, { pending }) });
  expect(document.body.textContent).toContain('person_7');
  expect(document.body.textContent).toContain('Request r1');
  expect(document.body.textContent).not.toContain('Check that both devices');
  expect(document.querySelector<HTMLButtonElement>('[data-testid="pairing-approve"]')?.disabled).toBe(false);
});

it('withholds approval and identity for legacy or incomplete evidence', async () => {
  for (const patch of [
    { commitmentBound: undefined },
    { comparisonCode: undefined },
    { approvalRef: undefined },
    { accountProofStatus: undefined },
    { account: { ...verifiedRequest.account, org: '' } },
  ]) {
    await render(<PairingApprovalDialog />, {
      view: on({ kind: 'quick' }, { pending: [{ ...verifiedRequest, ...patch }] }),
    });
    expect(document.body.textContent).toContain('This older request');
    expect(document.body.textContent).not.toContain('person_7');
    expect(document.body.textContent).not.toContain('X7KC');
    expect(document.querySelector<HTMLButtonElement>('[data-testid="pairing-approve"]')?.disabled).toBe(true);
  }
});

it.each([
  ['vi', vietnamese, 'Hết hạn sau', 'Yêu cầu r1 · Đường hầm trực tiếp · Lời mời 7'],
  ['zh-CN', chinese, '后过期', '请求 r1 · 直连隧道 · 邀请 7'],
] as const)('localizes the capped countdown and settles on resume in %s', async (locale, catalog, expiry, summary) => {
  vi.useFakeTimers();
  const unregister = registerLocaleCatalog(locale, catalog);
  try {
    setLocale(locale);
    const pending = [{ ...verifiedRequest, approvalExpiresAt: new Date(Date.now() + 300_000).toISOString() }];
    await render(<PairingApprovalDialog />, { view: on({ kind: 'quick' }, { pending }) });
    const timer = () => document.querySelector('[data-testid="pairing-approval-expires"]');
    expect(timer()?.textContent).toContain(expiry);
    expect(timer()?.textContent).toContain('3:00');
    expect(document.body.textContent).toContain(summary);
    expect(document.body.textContent).toContain(catalog['remote.approval.verified']);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(timer()?.textContent).toContain('2:59');
    vi.setSystemTime(Date.now() + 179_000);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(timer()).toBeNull();
    expect(document.body.textContent).toContain(catalog['remote.approval.settled']);
    expect(document.querySelector('[data-testid="pairing-approve"]')).toBeNull();
    expect(document.body.textContent).not.toContain('X7KC');
  } finally {
    await act(async () => unregister());
    vi.useRealTimers();
  }
});
