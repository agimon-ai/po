/**
 * How the extension addresses and authenticates to its server.
 *
 * `serverUrl` is a base, not an origin: under Po it is `<origin>/api/plugins/browse`,
 * so paths are appended to it instead of resolved against its root. The per-launch
 * token arrives in the bootstrap URL fragment, lives in `chrome.storage.session`,
 * and goes out as `x-browse-token` on HTTP and `?t=` on the WebSocket.
 */

export const LINK_TOKEN_STORAGE_KEY = 'browseLinkToken';
export const LINK_TOKEN_HEADER = 'x-browse-token';
export const LINK_TOKEN_PARAM = 't';
export const LINK_REJECTED_MESSAGE = 'Browse link rejected: rebuild the extension or relaunch the browser';

/** Append a path to a base URL, keeping the base's own path. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** The link token in a bootstrap URL's fragment, if any. */
export function readFragmentToken(rawUrl: string): string | undefined {
  try {
    return new URLSearchParams(new URL(rawUrl).hash.slice(1)).get(LINK_TOKEN_PARAM) || undefined;
  } catch {
    return undefined;
  }
}

/** Whether a status means the server refused this link, so retrying cannot help. */
export function isLinkRejected(status: number): boolean {
  return status === 401 || status === 403;
}

/** The stored link token. Undefined outside a trusted extension context or before bootstrap. */
export async function getLinkToken(): Promise<string | undefined> {
  try {
    const stored = await chrome.storage.session.get(LINK_TOKEN_STORAGE_KEY);
    const token = stored[LINK_TOKEN_STORAGE_KEY];
    return typeof token === 'string' && token ? token : undefined;
  } catch {
    return undefined;
  }
}

/** Store the token from a bootstrap, or clear a stale one when the bootstrap has none. */
export async function setLinkToken(token: string | undefined): Promise<void> {
  await (token
    ? chrome.storage.session.set({ [LINK_TOKEN_STORAGE_KEY]: token })
    : chrome.storage.session.remove(LINK_TOKEN_STORAGE_KEY));
}

/** Request headers carrying the token, merged over `headers`. */
export function linkHeaders(token: string | undefined, headers: Record<string, string> = {}): Record<string, string> {
  return token ? { ...headers, [LINK_TOKEN_HEADER]: token } : headers;
}
