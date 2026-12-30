import { describe, expect, it, vi } from 'vitest';

import {
  createAuthorFrontendLogger,
  isAuthorFrontendLogLevelEnabled,
  type AuthorFrontendEmitLogLevel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorLogger';

describe('authorFrontendLogger', () => {
  it('filters records below minimumLevel before invoking emit', () => {
    const calls: Array<{ level: AuthorFrontendEmitLogLevel; message: string; details: readonly unknown[] }> = [];
    const logger = createAuthorFrontendLogger('warn', (level, message, details) => {
      calls.push({ level, message, details });
    });

    expect(isAuthorFrontendLogLevelEnabled('info', 'warn')).toBe(false);
    expect(isAuthorFrontendLogLevelEnabled('warn', 'warn')).toBe(true);
    expect(isAuthorFrontendLogLevelEnabled('error', 'none')).toBe(false);

    logger.debug('debug-msg');
    logger.info('info-msg');
    logger.warn('warn-msg', 'extra');
    logger.error('error-msg');

    expect(calls).toEqual([
      { level: 'warn', message: 'warn-msg', details: ['extra'] },
      { level: 'error', message: 'error-msg', details: [] },
    ]);
  });

  it('routes warnings to the runtime console warn sink', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const logger = createAuthorFrontendLogger('info');
      logger.warn('Author frontend diagnostic', 'TypeError');
      expect(warn).toHaveBeenCalledWith('Author frontend diagnostic', 'TypeError');
    } finally {
      warn.mockRestore();
    }
  });
});
