import { HostTelemetry } from '@agimon-ai/po-contract';
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createEdgeLogger, resolveEdgeLogLevel } from '../src/composition/edgeLogger';
import { CloudflarePlatformLive, type DurableObjectPlatformOptions } from '../src/composition/platform';
import { fileFixture } from './support/fileFixture';

describe('po-cloudflare edge logging and CloudflarePlatformLive parity', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to info in production, debug in named environments, and honors PO_LOG_LEVEL', () => {
    expect(resolveEdgeLogLevel()).toBe('info');
    expect(resolveEdgeLogLevel({})).toBe('info');
    expect(resolveEdgeLogLevel({ PO_ENVIRONMENT: 'dev' })).toBe('debug');
    expect(resolveEdgeLogLevel({ PO_ENVIRONMENT: 'dev', PO_LOG_LEVEL: 'warn' })).toBe('warn');
    expect(resolveEdgeLogLevel({ PO_LOG_LEVEL: 'debug' })).toBe('debug');
  });

  it('gates Effect.logDebug in CloudflarePlatformLive without adding HostTelemetry', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const fixture1 = fileFixture();
    try {
      const prodLayer = CloudflarePlatformLive({
        storage: fixture1.storage as DurableObjectPlatformOptions['storage'],
        objectId: 'test-prod',
      });
      const services = Effect.runSync(Effect.scoped(Layer.build(prodLayer)));
      expect(services.mapUnsafe.has(HostTelemetry.key)).toBe(false);

      Effect.runSync(
        Effect.gen(function* () {
          yield* Effect.logDebug('prod-debug-dropped');
          yield* Effect.logInfo('prod-info-kept');
        }).pipe(Effect.provide(prodLayer)),
      );
      expect(debugSpy).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledTimes(1);
    } finally {
      fixture1.database.close();
    }

    debugSpy.mockClear();
    infoSpy.mockClear();

    const fixture2 = fileFixture();
    try {
      const debugLayer = CloudflarePlatformLive({
        storage: fixture2.storage as DurableObjectPlatformOptions['storage'],
        objectId: 'test-debug',
        env: { PO_LOG_LEVEL: 'debug' },
      });
      Effect.runSync(
        Effect.gen(function* () {
          yield* Effect.logDebug('env-debug-kept');
        }).pipe(Effect.provide(debugLayer)),
      );
      expect(debugSpy).toHaveBeenCalledTimes(1);
    } finally {
      fixture2.database.close();
    }
  });

  it('drops debug messages in createEdgeLogger at info and emits them at debug', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const prodLogger = createEdgeLogger({});
    prodLogger.debug('hidden');
    prodLogger.warn('shown');
    expect(debugSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('shown');

    const devLogger = createEdgeLogger({ PO_LOG_LEVEL: 'debug' });
    devLogger.debug('visible');
    expect(debugSpy).toHaveBeenCalledWith('visible');
  });
});
