import { describe, expect, it, vi } from 'vitest';

import {
  createAuthorLogger,
  isAuthorLogLevelEnabled,
  parseAuthorLogLevel,
  type AuthorEmitLogLevel,
} from '../../src/services/authorLogger';

describe('authorLogger', () => {
  it('normalizes log level strings', () => {
    expect(parseAuthorLogLevel('DEBUG')).toBe('debug');
    expect(parseAuthorLogLevel('warning')).toBe('warn');
    expect(parseAuthorLogLevel('off')).toBe('none');
    expect(parseAuthorLogLevel('unknown')).toBeUndefined();
    expect(parseAuthorLogLevel(123)).toBeUndefined();
  });

  it('drops records below minimumLevel before invoking emit', () => {
    const calls: Array<{ level: AuthorEmitLogLevel; message: string; details: readonly unknown[] }> = [];
    const logger = createAuthorLogger('info', (level, message, details) => {
      calls.push({ level, message, details });
    });

    expect(isAuthorLogLevelEnabled('debug', 'info')).toBe(false);
    expect(isAuthorLogLevelEnabled('warn', 'info')).toBe(true);
    expect(isAuthorLogLevelEnabled('fatal', 'none')).toBe(false);

    logger.trace('trace-msg');
    logger.debug('debug-msg');
    logger.info('info-msg');
    logger.warn('warn-msg', 'detail');
    logger.error('error-msg');
    logger.fatal('fatal-msg');

    expect(calls).toEqual([
      { level: 'info', message: 'info-msg', details: [] },
      { level: 'warn', message: 'warn-msg', details: ['detail'] },
      { level: 'error', message: 'error-msg', details: [] },
      { level: 'fatal', message: 'fatal-msg', details: [] },
    ]);
  });

  it('emits through the Effect console sink at the matching level', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const logger = createAuthorLogger('info');
      logger.warn('Author diagnostic');
      expect(warn).toHaveBeenCalledWith('Author diagnostic');
    } finally {
      warn.mockRestore();
    }
  });
});
