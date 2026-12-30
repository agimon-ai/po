import { describe, expect, it } from 'vitest';

import {
  allowedOriginsFromEnv,
  isLanNativeRoute,
  isPrivateRelayRoute,
  isPublicPairingRoute,
  LAN_NATIVE_ROUTES,
  LAN_SOCKET_PATH,
  listenerOf,
  proxyPublicOrigin,
  isProxyRoute,
  localOriginPolicy,
  originVerdict,
  PRIVATE_RELAY_PROTOCOL_ROUTE,
  PRIVATE_RELAY_ROUTES,
  PUBLIC_PAIRING_ROUTES,
  tunnelOriginPolicy,
} from '../../../src/services/remoteGuardPolicy';

describe('remote guard policy', () => {
  it('pins every public tunnel route exactly, so an addition needs review', () => {
    expect(PUBLIC_PAIRING_ROUTES).toEqual([
      { method: 'GET', path: '/' },
      { method: 'GET', path: '/pair' },
      { method: 'GET', path: '/manifest.webmanifest' },
      { method: 'GET', path: '/sw.js' },
      { method: 'GET', path: '/pwa/pwa.js' },
      { method: 'GET', path: '/pwa/icon-192.png' },
      { method: 'GET', path: '/pwa/icon-512.png' },
      { method: 'POST', path: '/api/remote/pair' },
      { method: 'POST', path: '/api/remote/pair/account' },
      { method: 'GET', path: '/api/remote/pair/status' },
      { method: 'POST', path: '/api/remote/passkeys/authenticate/begin' },
      { method: 'POST', path: '/api/remote/passkeys/authenticate/finish' },
      { method: 'POST', path: '/api/remote/passkeys/register/begin' },
      { method: 'POST', path: '/api/remote/passkeys/register/finish' },
      { method: 'POST', path: '/api/remote/device-auth/challenge' },
      { method: 'POST', path: '/api/remote/device-auth/authenticate' },
    ]);
    expect(isPublicPairingRoute('POST', '/api/remote/trusted-devices')).toBe(false);
    expect(isPublicPairingRoute('GET', '/api/remote/device-auth/challenge')).toBe(false);
    expect(isPublicPairingRoute('POST', '/api/remote/pair/account')).toBe(true);
    expect(isPublicPairingRoute('GET', '/api/remote/pair/account')).toBe(false);
    expect(isPublicPairingRoute('POST', '/api/remote/pair/account/extra')).toBe(false);
  });

  it('pins every route and the one socket path the private-network listener answers, so an addition needs review', () => {
    expect(LAN_NATIVE_ROUTES).toEqual([
      { method: 'POST', path: '/api/remote/pair' },
      { method: 'GET', path: '/api/remote/pair/status' },
      { method: 'POST', path: '/api/remote/device-auth/challenge' },
      { method: 'POST', path: '/api/remote/device-auth/authenticate' },
      { method: 'POST', path: '/api/remote/channel' },
      { method: 'POST', path: '/api/remote/request' },
    ]);
    expect(LAN_SOCKET_PATH).toBe('/api/ws');
    // A strict subset of what the tunnel answers without a device, plus the two sealed doors.
    for (const route of LAN_NATIVE_ROUTES)
      if (route.path !== '/api/remote/channel' && route.path !== '/api/remote/request')
        expect(isPublicPairingRoute(route.method, route.path)).toBe(true);
    expect(isLanNativeRoute('post', '/api/remote/pair')).toBe(true);
    for (const [method, path] of [
      ['GET', '/api/remote/pair'],
      ['POST', '/api/remote/pair/account'],
      ['POST', '/api/remote/pair/'],
      ['GET', '/pair'],
      ['GET', '/'],
      ['POST', '/api/remote/passkeys/authenticate/begin'],
      ['POST', '/api/remote/trusted-devices'],
      ['HEAD', '/api/remote/pair/status'],
    ] as const)
      expect(isLanNativeRoute(method, path), `${method} ${path}`).toBe(false);
  });

  it('gives the private relay the private network’s routes plus one protocol door, and gives the door to nobody else', () => {
    expect(PRIVATE_RELAY_PROTOCOL_ROUTE).toBe('/api/remote/protocol');
    expect(PRIVATE_RELAY_ROUTES).toEqual([...LAN_NATIVE_ROUTES, { method: 'POST', path: '/api/remote/protocol' }]);
    expect(isPrivateRelayRoute('post', '/api/remote/protocol')).toBe(true);
    for (const route of LAN_NATIVE_ROUTES) expect(isPrivateRelayRoute(route.method, route.path)).toBe(true);
    for (const [method, path] of [
      ['GET', '/api/remote/protocol'],
      ['PUT', '/api/remote/protocol'],
      ['POST', '/api/remote/protocol/'],
      ['POST', '/api/remote/protocol/x'],
      ['POST', '/api/ws'],
      ['GET', '/api/ws'],
      ['POST', '/api/remote'],
    ] as const)
      expect(isPrivateRelayRoute(method, path), `${method} ${path}`).toBe(false);
    // Neither the private network nor the public tunnel answers it.
    expect(isLanNativeRoute('POST', '/api/remote/protocol')).toBe(false);
    expect(isPublicPairingRoute('POST', '/api/remote/protocol')).toBe(false);
  });

  it('treats uncertain sockets as tunnel traffic and matches only exact public routes', () => {
    expect(listenerOf(undefined, 3000)).toBe('tunnel');
    expect(listenerOf(3000, undefined)).toBe('tunnel');
    expect(listenerOf(3000, 3000)).toBe('local');
    expect(listenerOf(3001, 3000)).toBe('tunnel');
    expect(isPublicPairingRoute('get', '/pair')).toBe(true);
    expect(isPublicPairingRoute('POST', '/api/remote/pair')).toBe(true);
    expect(isPublicPairingRoute('GET', '/pair/extra')).toBe(false);
    expect(isPublicPairingRoute('DELETE', '/pair')).toBe(false);
    expect(allowedOriginsFromEnv(undefined)).toEqual([]);
    expect(allowedOriginsFromEnv(' http://localhost:3001, ,https://other.example.com ')).toEqual([
      'http://localhost:3001',
      'https://other.example.com',
    ]);
  });

  it('normalizes the local allowlist and checks Host even on read requests', () => {
    const local = localOriginPolicy(3000, ['HTTPS://EXAMPLE.COM/path', 'bad origin']);
    expect(local.hosts.has('localhost:3000')).toBe(true);
    expect(local.hosts.has('localhost:7534')).toBe(true);
    expect(local.origins.has('https://example.com')).toBe(true);
    const input = {
      listener: 'local' as const,
      method: 'GET',
      isUpgrade: false,
      origin: undefined,
      host: ' LOCALHOST:3000 ',
      local,
      tunnel: undefined,
    };
    expect(originVerdict(input)).toBe('allow');
    expect(originVerdict({ ...input, host: undefined })).toBe('bad-host');
    expect(originVerdict({ ...input, host: 'evil.example.com' })).toBe('bad-host');
    expect(originVerdict({ ...input, origin: 'null' })).toBe('bad-origin');
    expect(originVerdict({ ...input, origin: 'https://example.com/path' })).toBe('allow');
    expect(originVerdict({ ...input, origin: 'https://evil.example.com' })).toBe('bad-origin');
  });

  it('requires a ready tunnel policy and Origin on mutations or upgrades', () => {
    const local = localOriginPolicy(3000);
    const tunnel = tunnelOriginPolicy('https://ACCESS.EXAMPLE.COM', [' ALIAS.EXAMPLE.COM ']);
    expect(tunnel.hosts.has('access.example.com:443')).toBe(true);
    expect(tunnel.hosts.has('alias.example.com')).toBe(true);
    expect(() => tunnelOriginPolicy('not a url')).toThrow('not a URL');
    const input = {
      listener: 'tunnel' as const,
      method: 'GET',
      isUpgrade: false,
      origin: undefined,
      host: 'access.example.com',
      local,
      tunnel,
    };
    expect(originVerdict({ ...input, tunnel: undefined })).toBe('not-ready');
    expect(originVerdict(input)).toBe('allow');
    expect(originVerdict({ ...input, method: 'HEAD' })).toBe('allow');
    expect(originVerdict({ ...input, method: 'POST' })).toBe('bad-origin');
    expect(originVerdict({ ...input, isUpgrade: true })).toBe('bad-origin');
    expect(originVerdict({ ...input, method: 'POST', origin: 'https://access.example.com' })).toBe('allow');
    expect(originVerdict({ ...input, method: 'POST', origin: 'https://another.example.com' })).toBe('bad-origin');
  });
});

describe('operator-managed HTTPS proxy', () => {
  it('pins the HTTPS authority and leaves loopback unchanged', () => {
    const origin = proxyPublicOrigin('https://Po.example:8443/');
    expect(origin).toBe('https://po.example:8443');
    const input = {
      method: 'POST',
      isUpgrade: false,
      origin,
      host: 'po.example:8443',
      local: localOriginPolicy(7533),
      tunnel: tunnelOriginPolicy(origin),
      listener: 'tunnel' as const,
    };
    expect(originVerdict(input)).toBe('allow');
    expect(originVerdict({ ...input, listener: 'local' })).toBe('bad-host');
    expect(originVerdict({ ...input, host: 'po.example' })).toBe('bad-host');
    expect(originVerdict({ ...input, origin: 'https://po.example' })).toBe('bad-origin');
  });
  it.each([
    '',
    'http://po.example',
    'https://user@po.example',
    'https://po.example/a',
    'https://po.example?',
    'https://po.example#',
    'https://po.example:0',
  ])('rejects %s', (value) => {
    expect(() => proxyPublicOrigin(value)).toThrow('PO_REMOTE_PUBLIC_ORIGIN');
  });
  it('limits direct access to bootstrap and sealed transport', () => {
    expect(isProxyRoute('GET', '/pair')).toBe(true);
    expect(isProxyRoute('POST', '/api/remote/request')).toBe(true);
    for (const path of [
      '/api/owner/device',
      '/api/remote',
      '/api/remote/enable',
      '/api/remote/pairing/ref/approve',
      '/api/remote/protocol',
    ]) {
      expect(isProxyRoute('GET', path)).toBe(false);
      expect(isProxyRoute('POST', path)).toBe(false);
    }
  });
});
