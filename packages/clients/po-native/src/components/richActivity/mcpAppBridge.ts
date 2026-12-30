const MAX_BYTES = 64 * 1024;
const MAX_MESSAGES = 128;
const MAX_PENDING = 16;

export const MCP_APP_METHODS = {
  callTool: 'mcp.apps.callTool',
  setState: 'mcp.apps.setState',
  followUp: 'mcp.apps.followUp',
  close: 'mcp.apps.close',
} as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every((key) => key in value);
}
export type McpAppMessage =
  | {
      token: string;
      type: 'request';
      id: number;
      method: keyof typeof MCP_APP_METHODS | 'openLink';
      input: Record<string, unknown>;
    }
  | { token: string; type: 'ready' | 'closed' | 'unsupported' | 'revoked' }
  | { token: string; type: 'resize'; height: number }
  | { token: string; type: 'fail'; message: string };

/** Validates the entire envelope before native can dispatch anything. The lease is never supplied by a page. */
export function parseMcpAppMessage(text: string, token: string): McpAppMessage | undefined {
  if (text.length > MAX_BYTES || new TextEncoder().encode(text).byteLength > MAX_BYTES) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined; // Malformed, untrusted bridge input is refused.
  }
  if (!record(value) || value.token !== token) return undefined;
  switch (value.type) {
    case 'ready':
    case 'closed':
    case 'unsupported':
    case 'revoked':
      return keys(value, ['token', 'type']) ? (value as McpAppMessage) : undefined;
    case 'resize':
      return keys(value, ['token', 'type', 'height']) &&
        typeof value.height === 'number' &&
        Number.isFinite(value.height)
        ? { token, type: 'resize', height: Math.min(1200, Math.max(80, Math.ceil(value.height))) }
        : undefined;
    case 'fail':
      return keys(value, ['token', 'type', 'message']) &&
        typeof value.message === 'string' &&
        value.message.length <= 4096
        ? (value as McpAppMessage)
        : undefined;
    case 'request': {
      if (
        !keys(value, ['token', 'type', 'id', 'method', 'input']) ||
        !Number.isSafeInteger(value.id) ||
        (value.id as number) < 1 ||
        !record(value.input)
      )
        return undefined;
      const input = value.input;
      const valid =
        value.method === 'callTool'
          ? keys(input, ['name', 'arguments']) &&
            typeof input.name === 'string' &&
            input.name.length > 0 &&
            input.name.length <= 256 &&
            record(input.arguments)
          : value.method === 'setState'
            ? keys(input, ['state'])
            : value.method === 'followUp'
              ? keys(input, ['prompt']) &&
                typeof input.prompt === 'string' &&
                input.prompt.length > 0 &&
                input.prompt.length <= 16000
              : value.method === 'close'
                ? keys(input, [])
                : value.method === 'openLink' && keys(input, ['url']) && isMcpAppLink(input.url);
      return valid ? (value as McpAppMessage) : undefined;
    }
    default:
      return undefined;
  }
}

/** Per-mount accounting. Disposing invalidates replies and every subsequent message. */
export function createMcpAppMessageGate(token: string, now: () => number = Date.now) {
  let live = true;
  let invalid = 0;
  let count = 0;
  let start = now();
  const pending = new Set<number>();
  return {
    accept(text: string): { message?: McpAppMessage; revoke: boolean } {
      if (!live) return { revoke: true };
      const time = now();
      if (time - start >= 1000) {
        start = time;
        count = 0;
      }
      if (++count > MAX_MESSAGES) {
        live = false;
        return { revoke: true };
      }
      const message = parseMcpAppMessage(text, token);
      if (!message) {
        if (++invalid >= 2) live = false;
        return { revoke: !live };
      }
      if (message.type === 'request') {
        if (pending.size >= MAX_PENDING || pending.has(message.id)) {
          live = false;
          return { revoke: true };
        }
        pending.add(message.id);
      }
      return { message, revoke: false };
    },
    finish(id: number): boolean {
      return live && pending.delete(id);
    },
    dispose(): void {
      live = false;
      pending.clear();
    },
  };
}

export function isMcpAppLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Present standard CSP fields win, even when empty or malformed. */
export function declaresFrameDomains(metadata: unknown): boolean {
  if (!record(metadata)) return false;
  const ui = record(metadata.ui) ? metadata.ui : undefined;
  if (metadata.ui !== undefined && !ui) return false;
  const standard = ui !== undefined && 'csp' in ui;
  const csp = standard ? ui.csp : metadata['openai/widgetCSP'];
  if (!record(csp)) return false;
  const domains = csp[standard ? 'frameDomains' : 'frame_domains'];
  return Array.isArray(domains) && domains.length > 0 && domains.every((domain) => typeof domain === 'string');
}

export function allowMcpAppNavigation(
  url: string,
  topFrame: boolean,
  platform: 'ios' | 'android',
  frameDomains: boolean,
): boolean {
  if (url === 'about:blank' || url === 'about:srcdoc') return true;
  // Android does not report inner navigation reliably. Its iframe CSP is mandatory in the browser host.
  return !topFrame && platform === 'ios' && frameDomains && isMcpAppLink(url);
}
