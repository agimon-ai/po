import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseServeOptions, serveHelp } from '../../src/services/serveOptions';
import {
  clientLogger,
  createClientLoggerLayer,
  getClientLogLevel,
  setClientLogLevel,
} from '../../src/web/lib/clientLogger';

describe('po-web clientLogger and serveOptions --log-level', () => {
  const initialLevel = getClientLogLevel();

  afterEach(() => {
    setClientLogLevel(initialLevel);
    vi.restoreAllMocks();
  });

  it('drops debug logs at info level and emits them at debug level', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    setClientLogLevel('info');
    clientLogger.debug('hidden-debug');
    clientLogger.warn('visible-warn');
    expect(debugSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('visible-warn');

    setClientLogLevel('debug');
    clientLogger.debug('shown-debug');
    expect(debugSpy).toHaveBeenCalledWith('shown-debug');
  });

  it('gates Effect.logDebug through createClientLoggerLayer and References.MinimumLogLevel', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    Effect.runSync(
      Effect.gen(function* () {
        yield* Effect.logDebug('effect-debug-dropped');
        yield* Effect.logInfo('effect-info-kept');
      }).pipe(Effect.provide(createClientLoggerLayer('info'))),
    );

    expect(debugSpy).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it('parses and validates --log-level in parseServeOptions and documents it in help', () => {
    expect(parseServeOptions(['--log-level', 'warn']).logLevel).toBe('warn');
    expect(parseServeOptions(['--log-level=debug']).logLevel).toBe('debug');
    expect(() => parseServeOptions(['--log-level', 'loud'])).toThrow(/--log-level expects one of/);
    expect(serveHelp()).toContain('--log-level <level>');
  });
});
