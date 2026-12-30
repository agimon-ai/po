import type { SessionMcpCall, SessionMcpInvocation } from '../../types/sessionMcpActivity';

const PREVIEW_LIMIT = 16_384;
const SECRET_KEY = /password|passphrase|secret|token|authorization|cookie|credential|api[-_]?key|private[-_]?key/iu;

/** How many calls one page of a session's history carries. */
export const SESSION_MCP_HISTORY_PAGE_SIZE = 50;

/** Bounded text previews only. Do not persist binary MCP content or authentication material. */
export function sessionMcpPreview(value: unknown): string {
  let remaining = PREVIEW_LIMIT;
  const seen = new WeakSet<object>();
  const clean = (item: unknown, depth: number): unknown => {
    if (remaining <= 0 || depth > 12) return '[truncated]';
    if (typeof item === 'string') {
      const text = item
        .replace(/Bearer\s+[^\s"']+/giu, 'Bearer [redacted]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[redacted]')
        .replace(/([?&](?:token|api_key|key|secret|password)=)[^&#\s"']*/giu, '$1[redacted]')
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[redacted]@');
      const bounded = text.slice(0, remaining);
      remaining -= bounded.length;
      return bounded.length < text.length ? `${bounded}\n[truncated]` : bounded;
    }
    if (item === null || typeof item !== 'object') return item;
    if (seen.has(item)) return '[circular]';
    seen.add(item);
    if (Array.isArray(item)) return item.slice(0, 100).map((entry) => clean(entry, depth + 1));
    return Object.fromEntries(
      Object.entries(item)
        .slice(0, 100)
        .map(([key, entry]) => [
          key,
          SECRET_KEY.test(key)
            ? '[redacted]'
            : key === 'data' && typeof entry === 'string'
              ? '[binary omitted]'
              : clean(entry, depth + 1),
        ]),
    );
  };
  try {
    const text = JSON.stringify(clean(value, 0), null, 2) ?? '';
    return text.length > PREVIEW_LIMIT ? `${text.slice(0, PREVIEW_LIMIT)}\n[truncated]` : text;
  } catch {
    return '[preview unavailable]';
  }
}

/** The stored form of one call: previews of its input and output, never the values themselves. */
export function sessionMcpCallRecord(
  clientName: string,
  invocation: SessionMcpInvocation,
): Omit<SessionMcpCall, 'sequence'> {
  return {
    id: invocation.id,
    toolName: invocation.toolName,
    clientName,
    startedAt: invocation.startedAt,
    finishedAt: invocation.finishedAt,
    status: invocation.status,
    input: sessionMcpPreview(invocation.input),
    ...(invocation.output === undefined ? {} : { output: sessionMcpPreview(invocation.output) }),
  };
}
