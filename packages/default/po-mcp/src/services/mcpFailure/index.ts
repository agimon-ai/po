// Never forward MCP messages, stacks, custom names or arbitrary codes: they can contain credentials.
const safeCodes = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'EIO',
  'ENOSPC',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
]);

export function mcpFailureKind(error: unknown): string {
  try {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      const code = error.code;
      if (typeof code === 'string' && safeCodes.has(code)) return code;
    }
    if (error instanceof SyntaxError) return 'invalid syntax';
    if (error instanceof TypeError) return 'type error';
    if (error instanceof Error) {
      if (error.name === 'AbortError') return 'cancelled';
      if (error.name === 'TimeoutError') return 'timeout';
      return 'unclassified error';
    }
    return 'non-error rejection';
  } catch {
    // A remote wrapper may throw on property access. Keep the original recovery path intact.
    return 'unreadable failure';
  }
}
