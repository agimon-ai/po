import { describe, expect, it, vi } from 'vitest';

import { createStdioSafeLogger, parseProxyLogLevel } from '../../src/services/logger';

describe('po-mcp-proxy logger', () => {
  it('parses canonical levels and aliases', () => {
    expect(parseProxyLogLevel('DEBUG')).toBe('debug');
    expect(parseProxyLogLevel('warning')).toBe('warn');
    expect(parseProxyLogLevel('silent')).toBe('none');
    expect(parseProxyLogLevel('off')).toBe('none');
    expect(parseProxyLogLevel('all')).toBe('trace');
    expect(parseProxyLogLevel('unknown')).toBeUndefined();
  });

  it('defaults createStdioSafeLogger to info and honors minimumLogLevel / PO_LOG_LEVEL', () => {
    const write = vi.fn();
    const logger = createStdioSafeLogger({ write });
    logger.trace('drop-trace');
    logger.debug('drop-debug');
    logger.info('keep-info');
    logger.warn('keep-warn');
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(1, 'keep-info', undefined);
    expect(write).toHaveBeenNthCalledWith(2, 'keep-warn', undefined);

    write.mockClear();
    const debugLogger = createStdioSafeLogger({ env: { PO_LOG_LEVEL: 'debug' }, write });
    debugLogger.trace('drop-trace');
    debugLogger.debug('keep-debug', { ok: true });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('keep-debug', { ok: true });
  });
});
