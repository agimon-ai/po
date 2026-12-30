import { encodePoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import {
  accountRelayOwnerSignal,
  accountRelayPartition,
  bindAccountRelay,
  onAccountRelayChange,
  pairedHosts,
  type AccountRelayIdentity,
} from '@agimon-ai/po-web-dashboard';
import { bindBrowserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';

import { CLOUD_PROXY_PREFIX, type CloudAccountStatus } from '../../types/cloud';
import { currentClientMetadata } from './clientIdentity';

const relayId = /^relay-[a-zA-Z0-9_-]{43}$/u;
const socketRoute = /^\/api\/(?:ws|workspaces\/[a-zA-Z0-9_-]{1,128}\/sessions\/[a-zA-Z0-9_-]{1,128}\/ws)$/u;

// Never put a gateway route id into the UUID namespace, or reuse a direct host's identity.
// Include the authority so even a retained host handle cannot follow a change of account or grant.
async function namespace(route: string, identity: AccountRelayIdentity) {
  const bytes = new TextEncoder().encode(JSON.stringify(['po-account-relay', route, identity]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  hash[6] = (hash[6] & 15) | 128;
  hash[8] = (hash[8] & 63) | 128;
  const hex = Array.from(hash.slice(0, 16), (n) => n.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

interface Computer {
  hostId: string;
  generation: number;
  grantEpoch: string;
  protocolVersion: number;
  online: boolean;
  state: string;
  terminal?: string;
}

export type StartRelay = (hostId: string, open: (path: string) => WebSocket, signal: AbortSignal) => void;

/** All requests are same-origin. Desktop's launch-key proxy alone adds the cookie. */
export function createAccountRelays(request: typeof fetch, desktop: boolean, start?: StartRelay) {
  const prefix = desktop ? CLOUD_PROXY_PREFIX : '';
  let owner: AbortController | undefined;
  const connections = new Map<string, (path: string) => WebSocket>();
  function stop() {
    const previous = owner;
    owner = undefined;
    previous?.abort();
  }
  async function refresh(account: CloudAccountStatus) {
    stop();
    const { issuer, subject: userId, org: orgId } = account;
    if (
      !account.signedIn ||
      account.offline ||
      account.cloud === false ||
      account.verified === false ||
      (account.verification && account.verification !== 'live') ||
      !issuer ||
      !userId ||
      !orgId ||
      !/^[a-zA-Z0-9_-]{1,128}$/u.test(orgId) ||
      (!desktop && issuer !== location.origin)
    )
      return;
    const current = new AbortController();
    owner = current;
    const signal = AbortSignal.any([current.signal, accountRelayOwnerSignal()]);
    const headers = { 'x-po-org': orgId, 'x-po-relay-subject': encodeURIComponent(userId) };
    async function read(path: string, signalOverride = signal) {
      signal.throwIfAborted();
      const response = await request(prefix + path, {
        signal: signalOverride,
        headers,
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Relay unavailable.');
      return response.json();
    }
    try {
      const bootstrap = await read('/api/auth/bootstrap');
      if (
        bootstrap.version !== 1 ||
        bootstrap.kind !== 'hosted' ||
        bootstrap.issuer !== issuer ||
        bootstrap.session?.userId !== userId ||
        bootstrap.session.org !== orgId
      )
        return;
      const { computers } = (await read('/api/owner/relay-computers')) as { computers: Computer[] };
      if (!Array.isArray(computers) || new Set(computers.map((c) => c.hostId)).size !== computers.length) return;
      for (const computer of computers) {
        const { hostId: route, generation, grantEpoch } = computer;
        if (
          typeof route !== 'string' ||
          !relayId.test(route) ||
          computer.protocolVersion !== 1 ||
          computer.state !== 'online' ||
          computer.online !== true ||
          computer.terminal ||
          !Number.isSafeInteger(generation) ||
          generation < 1 ||
          typeof grantEpoch !== 'string' ||
          !/^[1-9]\d{0,19}$/u.test(grantEpoch)
        )
          continue;
        const identity = { issuer, userId, orgId, generation, grantEpoch };
        const hostId = await namespace(route, identity);
        signal.throwIfAborted();
        if (pairedHosts().some((entry) => entry.grant.hostId === hostId)) continue;
        const base = prefix + '/hosts/' + route;
        const lifetime = new AbortController();
        const cancel = () => lifetime.abort();
        const sockets = new Set<WebSocket>();
        const unbind = bindBrowserTransport(
          {
            active: () => false,
            async fetch(path, init) {
              const url = new URL(base + path, location.origin);
              if (!path.startsWith('/api/') || !url.pathname.startsWith(base + '/api/'))
                throw new Error('Invalid relay path.');
              const pinned = new Headers(init?.headers);
              for (const [name, value] of Object.entries(headers)) pinned.set(name, value);
              pinned.set('x-po-relay-version', '1');
              pinned.set('x-po-relay-generation', String(generation));
              pinned.set('x-po-relay-epoch', grantEpoch);
              const active = init?.signal ? AbortSignal.any([init.signal, lifetime.signal]) : lifetime.signal;
              active.throwIfAborted();
              const response = await request(url.href, {
                ...init,
                headers: pinned,
                credentials: 'same-origin',
                redirect: 'error',
                cache: 'no-store',
                signal: active,
              });
              active.throwIfAborted();
              if ([401, 410, 426].includes(response.status)) cancel();
              else if ([403, 404, 409, 503].includes(response.status)) await verifyAdmission();
              return response;
            },
          },
          hostId,
        );
        let checking = 0;
        // A refused operation (for example sending on a read-only grant) does not end the host.
        async function verifyAdmission() {
          checking++;
          try {
            const check = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(10000)]);
            const listing = await read('/api/owner/relay-computers', check);
            const matches = (listing.computers as Computer[]).filter((entry) => entry.hostId === route);
            const next = matches[0];
            if (
              matches.length !== 1 ||
              next.terminal ||
              next.protocolVersion !== 1 ||
              next.state !== 'online' ||
              next.online !== true ||
              next.generation !== generation ||
              next.grantEpoch !== grantEpoch
            )
              cancel();
          } catch {
            cancel();
          } finally {
            checking--;
          }
        }
        // Normal closes can also mean revocation. Never redial before checking the
        // authenticated route through this binding, not the default host.
        async function probe(path: string) {
          checking++;
          try {
            const response = await browserTransportForHost(hostId).fetch(
              path === '/api/ws' ? '/api/workspaces' : path.slice(0, -3),
              { signal: AbortSignal.timeout(10000) },
            );
            if (!response.ok) cancel();
            await response.body?.cancel();
          } catch {
            cancel();
          } finally {
            checking--;
          }
        }
        const open = (path: string) => {
          if (checking) throw new Error('Checking relay access.');
          lifetime.signal.throwIfAborted();
          if (!socketRoute.test(path)) throw new Error('Invalid relay socket.');
          const url = new URL(base + path, location.origin);
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
          const bytes = new TextEncoder().encode(JSON.stringify([1, orgId, userId, generation, grantEpoch]));
          url.searchParams.set(
            'poRelay',
            btoa(String.fromCharCode(...bytes))
              .replaceAll('+', '-')
              .replaceAll('/', '_')
              .replace(/=+$/u, ''),
          );
          url.searchParams.set('poClient', encodePoClientMetadata(currentClientMetadata()));
          const socket = new WebSocket(url.href);
          sockets.add(socket);
          socket.addEventListener(
            'close',
            (event) => {
              sockets.delete(socket);
              if (lifetime.signal.aborted) return;
              if (event.code === 4401 || event.code === 4403) return cancel();
              void probe(path);
            },
            { once: true },
          );
          return socket;
        };
        connections.set(hostId, open);
        bindAccountRelay(hostId, identity);
        const release = onAccountRelayChange((id) => {
          if (id === hostId) cancel();
        });
        lifetime.signal.addEventListener(
          'abort',
          () => {
            signal.removeEventListener('abort', cancel);
            release();
            connections.delete(hostId);
            unbind();
            for (const socket of sockets) socket.close();
            bindAccountRelay(hostId, null);
          },
          { once: true },
        );
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted || !accountRelayPartition(hostId)) cancel();
        else start?.(hostId, open, lifetime.signal);
      }
    } catch {
      // Discovery failed: revoke any partial bindings, never fall back to a paired host.
      // A superseded refresh must not tear down the newer account.
      if (owner === current) stop();
      return undefined;
    }
  }
  return { refresh, stop, connections };
}
