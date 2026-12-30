/**
 * Extension link served on a host's own port.
 *
 * Returns the pieces a host mounts as a global API: the public routes the Chrome
 * extension reaches with its per-launch token, a fetch handler for the extension
 * HTTP routes, and a WebSocket upgrade that feeds the runtime's WebSocketHub.
 * The host runs its own Host, Origin and size checks and calls `authenticate`
 * before `fetch` or `upgrade`.
 */

import { Hono } from 'hono';
import { WSContext } from 'hono/ws';

import type { BrowseRuntime } from '../container/index.js';
import { browseLog } from '../utils/logger.js';
import { createExtensionRoutes } from './extension-routes.js';
import { LINK_TOKEN_HEADER, LINK_TOKEN_QUERY_PARAM } from './extensionLinkTokens.js';
import { wireExtensionHub } from './websocket-routes.js';

/** Structural copy of Po's `PoApiSocket`, so browse-tool does not depend on po-core. */
export interface PoApiSocketLike {
  readonly isOpen: boolean;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (data: string | Uint8Array) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
}

export interface ExtensionLink {
  publicRoutes: {
    paths: readonly string[];
    authenticate(request: Request): boolean;
  };
  handler: {
    fetch(request: Request): Promise<Response>;
    upgrade(request: Request, socket: PoApiSocketLike): void;
  };
  /** Revokes every token and removes the hub handlers. */
  revokeAll(): void;
}

const WS_PATH = /^\/ws\/extension\/([^/]+)$/;
const WS_OPEN = 1;
const WS_CLOSED = 3;
const CLOSE_POLICY_VIOLATION = 1008;
const CLOSE_INTERNAL_ERROR = 1011;

function socketBrowserId(url: URL): string | undefined {
  const match = WS_PATH.exec(url.pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export function createExtensionLink(runtime: BrowseRuntime): ExtensionLink {
  const { linkTokens: tokens, webSocketHub: hub, browserService } = runtime;
  const app = new Hono();
  app.route('/extension', createExtensionRoutes(runtime));
  const unwire = wireExtensionHub(runtime);

  const authenticate = (request: Request): boolean => {
    const url = new URL(request.url);
    const browserId = socketBrowserId(url);
    const token =
      browserId !== undefined ? url.searchParams.get(LINK_TOKEN_QUERY_PARAM) : request.headers.get(LINK_TOKEN_HEADER);
    const owner = tokens.match(token, browserId);
    if (owner === undefined) return false;
    // A closed browser's token stops working; drop it and prune other closed browsers' tokens.
    if (!browserService.getBrowser(owner)) {
      tokens.revoke(owner);
      return false;
    }
    tokens.prune((id) => Boolean(browserService.getBrowser(id)));
    return true;
  };

  const upgrade = (request: Request, socket: PoApiSocketLike): void => {
    const browserId = socketBrowserId(new URL(request.url));
    if (!browserId) {
      socket.close(CLOSE_POLICY_VIOLATION, 'Missing browserId');
      return;
    }
    const ws = new WSContext({
      send: (data) => socket.send(typeof data === 'string' ? data : new Uint8Array(data)),
      close: (code, reason) => socket.close(code, reason),
      get readyState() {
        return socket.isOpen ? WS_OPEN : WS_CLOSED;
      },
    });
    let connectionId: string;
    try {
      connectionId = hub.addConnection(ws, browserId);
    } catch (error) {
      browseLog.warn('[ExtensionLink] Rejected extension socket:', error instanceof Error ? error.message : error);
      socket.close(CLOSE_INTERNAL_ERROR, 'Internal server error');
      return;
    }
    socket.onMessage((data) => {
      hub.handleMessage(connectionId, typeof data === 'string' ? data : new TextDecoder().decode(data));
    });
    socket.onClose(() => hub.removeConnection(connectionId));
  };

  return {
    publicRoutes: { paths: ['/extension', '/ws/extension'], authenticate },
    handler: {
      fetch: async (request) => app.fetch(request),
      upgrade,
    },
    revokeAll: () => {
      tokens.revokeAll();
      unwire();
    },
  };
}
