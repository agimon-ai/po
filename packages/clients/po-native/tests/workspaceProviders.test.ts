import { DEFAULT_TEMPLATE_ID, type FederationGrant } from '@agimon-ai/po-core/native';
import { createAccountGrants, type AccountRecord } from '@agimon-ai/po-identity/account';
import { resolveNativeTemplate } from '@agimon-ai/po-web-dashboard/core';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  createWorkspaceProviderClient,
  parseConsentList,
  parseProviderNetwork,
  parseWorkspaceProviders,
} from '../src/services/workspaceProviders';

const ui = vi.hoisted(() => ({ filter: null as string | null }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [ui.filter, vi.fn()],
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  Badge: 'badge',
  Button: 'button',
  HostFilter: 'host-filter',
  HostTag: 'host-tag',
  InfoStrip: 'info-strip',
  fontOf: (value: string) => value,
}));
vi.mock('react-native', () => ({ Text: 'text', View: 'view' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
import { WorkspaceProvidersView } from '../src/screens/WorkspaceProviders';
function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...elements(element.props.children)];
}
it('filters providers and candidates together and hands approval to pushed navigation', () => {
  ui.filter = 'other';
  const onSelect = vi.fn();
  const candidate = { hostId: 'other', packageName: 'po-calendar', operations: ['list', 'update'] };
  const nodes = elements(
    WorkspaceProvidersView({
      providers: [{ ...row, reason: undefined, provenance: 'own', status: 'available', operations: [] }],
      candidates: [candidate],
      onSelect,
      onApprove: vi.fn(),
      onRevoke: vi.fn(),
    }),
  );
  expect(nodes.filter((node) => node.type === ('host-tag' as unknown)).map((node) => node.props.label)).toEqual([
    'other',
  ]);
  const review = nodes.find(
    (node) => node.type === ('button' as unknown) && node.props.children === 'Review provider',
  )!;
  (review.props.onPress as () => void)();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(candidate);
  expect(nodes.some((node) => String(node.type).includes('Sheet'))).toBe(false);
  ui.filter = null;
});

it('offers inline renewal from retained expiry with an injected clock', () => {
  const onSelect = vi.fn();
  const nodes = elements(
    WorkspaceProvidersView({
      providers: [
        {
          ...row,
          provenance: 'consented',
          status: 'available',
          reason: undefined,
          expiresAt: 1000,
          operations: [{ scope: 'workspace', names: ['list', 'update'] }],
        },
      ],
      candidates: [],
      now: () => 1001,
      onSelect,
      onApprove: vi.fn(),
      onRevoke: vi.fn(),
    }),
  );
  const strip = nodes.find((node) => node.type === ('info-strip' as unknown))!;
  (strip.props.onAction as () => void)();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith({
    hostId: 'desk',
    packageName: 'calendar',
    operations: ['list', 'update'],
  });
});

const account: AccountRecord = {
  issuer: 'https://identity.example',
  subject: 'owner',
  alias: 'device',
  deviceId: 'device',
  publicKey: 'key',
  assurance: 'hardware',
  trust: 'tofu',
  revocationEpoch: 0,
};
const row = {
  hostId: 'desk',
  packageName: 'calendar',
  version: '1',
  provenance: 'own',
  status: 'unavailable',
  reason: 'manifest-expired',
  operations: [{ scope: 'workspace', names: ['list'] }],
};
describe('workspace providers', () => {
  it('parses providers independently from the template decision and rejects malformed rows', () => {
    const body = {
      nativeTemplate: { id: 'configured', mount: { scope: 'host' } },
      workspaces: [
        { id: 'work', providers: [row, { ...row, operations: [{ scope: 'workspace', names: ['INVALID'] }] }, null] },
      ],
    };
    expect(parseWorkspaceProviders(body, 'work')).toEqual([row]);
    expect(parseWorkspaceProviders(body, 'other')).toBeUndefined();
    expect(body.nativeTemplate.id).toBe('configured');
    expect(parseWorkspaceProviders({ workspaces: [{ id: 'work' }] }, 'work')).toBeUndefined();
    expect(parseProviderNetwork({ network: { hostId: 'h', networkId: 'n' } })).toEqual({ hostId: 'h', networkId: 'n' });
    expect(parseProviderNetwork({ network: { hostId: 'h' } })).toBeUndefined();
  });
  it('keeps host operations and refuses the old scope', () => {
    const hosted = (scope: string) => ({ ...row, operations: [{ scope, names: ['list'] }] });
    expect(() =>
      parseWorkspaceProviders({ workspaces: [{ id: 'work', providers: [hosted('global')] }] }, 'work'),
    ).toThrow("The 'global' scope was renamed to 'host'. Update this client.");
    for (const scope of ['host'])
      expect(parseWorkspaceProviders({ workspaces: [{ id: 'work', providers: [hosted(scope)] }] }, 'work')).toEqual([
        hosted('host'),
      ]);
  });
  it.each(['roster-stale', 'host-removed'])(
    'retains unavailable display provenance for %s without offering authority',
    (reason) => {
      const unavailable = { ...row, reason };
      expect(parseWorkspaceProviders({ workspaces: [{ id: 'work', providers: [unavailable] }] }, 'work')).toEqual([
        unavailable,
      ]);
    },
  );
  it('retains configured, Advanced, then first-by-id template fallback', () => {
    const template = (id: string) => ({
      id,
      pluginId: id,
      label: id,
      description: '',
      contractVersion: 2 as const,
      screens: { sessions: () => null, session: () => null },
    });
    const templates = ['z', DEFAULT_TEMPLATE_ID, 'a'].map(template);
    expect(resolveNativeTemplate(templates, 'z')?.id).toBe('z');
    expect(resolveNativeTemplate(templates, 'missing')?.id).toBe(DEFAULT_TEMPLATE_ID);
    expect(
      resolveNativeTemplate(
        templates.filter((item) => item.id !== DEFAULT_TEMPLATE_ID),
        undefined,
      )?.id,
    ).toBe('a');
    expect(resolveNativeTemplate([], 'missing')).toBeUndefined();
  });
  it('retains finite consent expiry for renewal without treating consent as authority', () => {
    const consent = { workspaceId: 'w', providerHostId: 'p', packageName: 'calendar', expiresAt: 1000 };
    expect(
      parseConsentList({
        consents: [consent, { ...consent, expiresAt: '1000' }, { ...consent, expiresAt: Infinity }],
        candidates: [],
      }).consents,
    ).toEqual([consent]);
  });
  it('validates consent candidate operation names', () => {
    expect(
      parseConsentList({
        consents: [],
        candidates: [
          { hostId: 'h', packageName: 'calendar', version: '1', operations: ['not valid'], manifestExpiresAt: 42 },
        ],
      }).candidates,
    ).toEqual([]);
    expect(() => parseConsentList({})).toThrow('invalid');
  });
  it('renews by signing read and write C5 grants and POSTs their exact package-bound shape to the home', async () => {
    const sign = vi.fn(async (_record: AccountRecord, payload: FederationGrant) => ({
      tag: 'po/grant/v1' as const,
      payload,
      signature: 'signed',
    }));
    const grants = createAccountGrants({
      storage: { read: async () => [], write: vi.fn() },
      account: async () => account,
      sign,
      now: () => 1_000,
    });
    const proof = vi.fn(async () => ({ tag: 'po/request/v1' as const, payload: {} as never, signature: 'proof' }));
    const request = vi.fn(async (_path: string, _init?: RequestInit) =>
      Response.json({ consents: [], candidates: [] }),
    );
    const client = createWorkspaceProviderClient(
      { request, account: async () => ({ record: account, token: 'C1' }), trust: { request: proof }, grants },
      { hostId: 'home', networkId: 'network', workspaceId: 'work/encoded' },
    );
    await client.approve({
      hostId: 'provider',
      packageName: '@po/calendar',
      operations: ['update', 'list', 'get', 'create', 'history'],
    });
    expect(sign).toHaveBeenCalledTimes(2);
    expect(sign.mock.calls.map((call) => call[1].operations)).toEqual([
      ['get', 'history', 'list'],
      ['create', 'update'],
    ]);
    for (const [, payload] of sign.mock.calls)
      expect(payload).toMatchObject({
        targetHostId: 'provider',
        callingHostId: 'home',
        workspaceId: 'work/encoded',
        networkId: 'network',
        constraints: { package: '@po/calendar' },
        redelegable: false,
        issuedAt: 1_000,
      });
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe('/api/network/workspaces/work%2Fencoded/consents');
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
    const body = JSON.parse(init.body);
    expect(Object.keys(body).sort()).toEqual(['grants', 'packageName', 'providerHostId']);
    expect(body.grants).toHaveLength(2);
    expect(proof).toHaveBeenCalledWith(
      account,
      'C1',
      expect.objectContaining({ destinationHostId: 'home', canonicalTarget: path, body: init?.body, method: 'POST' }),
    );
    await client.approve({ hostId: 'provider', packageName: '@po/calendar', operations: ['list', 'update'] });
    const renewal = request.mock.calls[1]?.[1];
    if (typeof renewal?.body !== 'string') throw new Error('Expected renewal JSON');
    expect(JSON.parse(renewal.body).grants).toHaveLength(2);
    await client.list();
    await client.revoke('provider', '@po/calendar');
    expect(request.mock.calls[3]?.[0]).toBe(`${path}/provider/%40po%2Fcalendar`);
    expect(request.mock.calls[3]?.[1]?.method).toBe('DELETE');
  });
  it('never POSTs if either signing step fails', async () => {
    const request = vi.fn();
    const client = createWorkspaceProviderClient(
      {
        request,
        account: async () => ({ record: account, token: 'C1' }),
        trust: { request: vi.fn() },
        grants: {
          providerConsent: async () => {
            throw new Error('Cancelled');
          },
        },
      },
      { hostId: 'home', networkId: 'n', workspaceId: 'w' },
    );
    await expect(
      client.approve({ hostId: 'p', packageName: 'calendar', operations: ['list', 'create'] }),
    ).rejects.toThrow('Cancelled');
    expect(request).not.toHaveBeenCalled();
  });
});
