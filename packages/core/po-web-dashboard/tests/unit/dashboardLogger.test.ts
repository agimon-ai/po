import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createDashboardLogger,
  dashboardLogger,
  emitToBrowserConsole,
  getDashboardLogLevel,
  resetDashboardLogLevel,
  setDashboardLogLevel,
} from '../../src/web/lib/dashboardLogger';

describe('dashboardLogger', () => {
  afterEach(() => {
    resetDashboardLogLevel();
    delete (globalThis as Record<string, unknown>).__PO_LOG_LEVEL__;
    vi.restoreAllMocks();
  });

  it('supports runtime level overrides and global __PO_LOG_LEVEL__ config', () => {
    (globalThis as Record<string, unknown>).__PO_LOG_LEVEL__ = 'warn';
    expect(getDashboardLogLevel()).toBe('warn');
    expect(dashboardLogger.minimumLevel).toBe('warn');
    expect(dashboardLogger.isEnabled('info')).toBe(false);
    expect(dashboardLogger.isEnabled('warn')).toBe(true);

    setDashboardLogLevel('error');
    expect(getDashboardLogLevel()).toBe('error');
    expect(dashboardLogger.isEnabled('warn')).toBe(false);
    expect(dashboardLogger.isEnabled('error')).toBe(true);
  });

  it('drops debug and trace records when minimum level is info', () => {
    setDashboardLogLevel('info');
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    dashboardLogger.trace('wire frame');
    dashboardLogger.debug('transient retry', { attempt: 1 });
    dashboardLogger.info('lifecycle event');
    dashboardLogger.warn('recoverable issue', { code: 'E_RETRY' });
    dashboardLogger.error('operation failed', { error: new Error('boom') });

    expect(debug).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('lifecycle event');
    expect(warn).toHaveBeenCalledWith('recoverable issue', { code: 'E_RETRY' });
    expect(error).toHaveBeenCalledWith('operation failed', { error: new Error('boom') });
  });

  it('creates isolated leveled loggers and omits empty attribute objects', () => {
    const events: Array<{ level: string; message: string; attributes?: Readonly<Record<string, unknown>> }> = [];
    const logger = createDashboardLogger({
      minimumLevel: 'warn',
      emit: (level, message, attributes) => {
        events.push({ level, message, attributes });
      },
    });
    logger.debug('ignored');
    logger.info('ignored');
    logger.warn('kept', { reason: 'sustained' });
    expect(events).toEqual([{ level: 'warn', message: 'kept', attributes: { reason: 'sustained' } }]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    emitToBrowserConsole('warn', 'no attrs', {});
    expect(warn).toHaveBeenCalledWith('no attrs');
  });
});
