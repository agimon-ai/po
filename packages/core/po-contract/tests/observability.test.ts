import { Effect, Logger, References, Tracer } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  createLiveValue,
  createPoLogger as rootCreatePoLogger,
  foldDeliveries,
  HostTelemetry,
  leveledLogger as rootLeveledLogger,
  type PoHostTelemetryService,
  resolvePoLogLevel as rootResolvePoLogLevel,
} from '../src/exports';
import {
  createPoLogger,
  fromEffectLogLevel,
  isPoLogLevelEnabled,
  leveledLogger,
  ObservabilityLive,
  ObservabilityLoggerLayer,
  parsePoLogLevel,
  PO_LOG_LEVEL_RANK,
  PO_LOG_LEVELS,
  PO_TO_EFFECT_LOG_LEVEL,
  PO_TO_EFFECT_SEVERITY,
  type PoEmitLogLevel,
  type PoLogLevel,
  resolvePoLogLevel,
  sanitizedLogger,
  type TelemetrySanitizer,
  toEffectLogLevel,
  toEffectSeverity,
} from '../src/exports/observability';

function makeStubSanitizer(): {
  readonly sanitizer: TelemetrySanitizer;
  readonly attributesSpy: ReturnType<typeof vi.fn>;
  readonly errorSpy: ReturnType<typeof vi.fn>;
} {
  const attributesSpy = vi.fn((attrs: Readonly<Record<string, unknown>>) => {
    const out: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        out[k] = v;
      }
    }
    return out;
  });
  const errorSpy = vi.fn((error: unknown) => ({
    'error.type': error instanceof Error ? error.name : 'UnknownError',
  }));
  return {
    sanitizer: {
      attributes: attributesSpy,
      error: errorSpy,
    },
    attributesSpy,
    errorSpy,
  };
}

describe('@agimon-ai/po-contract/observability', () => {
  it('re-exports log level and logger helpers from the root entrypoint', () => {
    expect(rootCreatePoLogger).toBe(createPoLogger);
    expect(rootLeveledLogger).toBe(leveledLogger);
    expect(rootResolvePoLogLevel).toBe(resolvePoLogLevel);
  });

  it('defines strictly increasing level ranks and Effect level mappings', () => {
    for (let i = 1; i < PO_LOG_LEVELS.length; i += 1) {
      const prev = PO_LOG_LEVELS[i - 1]!;
      const curr = PO_LOG_LEVELS[i]!;
      expect(PO_LOG_LEVEL_RANK[curr]).toBeGreaterThan(PO_LOG_LEVEL_RANK[prev]);
    }
    for (const level of PO_LOG_LEVELS) {
      const effectLevel = toEffectLogLevel(level);
      expect(effectLevel).toBe(PO_TO_EFFECT_LOG_LEVEL[level]);
      expect(fromEffectLogLevel(effectLevel)).toBe(level);
      if (level !== 'none') {
        expect(toEffectSeverity(level)).toBe(PO_TO_EFFECT_SEVERITY[level]);
      }
    }
    expect(fromEffectLogLevel('All')).toBe('trace');
  });

  it('parses canonical log levels and aliases case-insensitively', () => {
    expect(parsePoLogLevel('trace')).toBe('trace');
    expect(parsePoLogLevel(' DEBUG ')).toBe('debug');
    expect(parsePoLogLevel('Info')).toBe('info');
    expect(parsePoLogLevel('warn')).toBe('warn');
    expect(parsePoLogLevel('WARNING')).toBe('warn');
    expect(parsePoLogLevel('error')).toBe('error');
    expect(parsePoLogLevel('fatal')).toBe('fatal');
    expect(parsePoLogLevel('none')).toBe('none');
    expect(parsePoLogLevel('silent')).toBe('none');
    expect(parsePoLogLevel('OFF')).toBe('none');
    expect(parsePoLogLevel('all')).toBe('trace');

    expect(parsePoLogLevel('')).toBeUndefined();
    expect(parsePoLogLevel('   ')).toBeUndefined();
    expect(parsePoLogLevel('verbose')).toBeUndefined();
    expect(parsePoLogLevel(42)).toBeUndefined();
    expect(parsePoLogLevel(undefined)).toBeUndefined();
  });

  it('evaluates isPoLogLevelEnabled across all levels including none', () => {
    const emitLevels: readonly PoEmitLogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
    for (const candidate of emitLevels) {
      expect(isPoLogLevelEnabled(candidate, 'none')).toBe(false);
      expect(isPoLogLevelEnabled(candidate, 'trace')).toBe(true);
    }
    expect(isPoLogLevelEnabled('trace', 'info')).toBe(false);
    expect(isPoLogLevelEnabled('debug', 'info')).toBe(false);
    expect(isPoLogLevelEnabled('info', 'info')).toBe(true);
    expect(isPoLogLevelEnabled('warn', 'info')).toBe(true);
    expect(isPoLogLevelEnabled('error', 'info')).toBe(true);
    expect(isPoLogLevelEnabled('fatal', 'info')).toBe(true);
  });

  it('recognizes only named environments and rejects inherited property names', () => {
    for (const PO_ENVIRONMENT of ['dev', 'test', 'staging', 'local']) {
      expect(resolvePoLogLevel({ env: { PO_ENVIRONMENT } }).level).toBe('debug');
    }
    expect(resolvePoLogLevel({ env: { PO_ENVIRONMENT: 'other', NODE_ENV: 'development' } }).level).toBe('info');
    expect(parsePoLogLevel('constructor')).toBeUndefined();
    expect(parsePoLogLevel('__proto__')).toBeUndefined();
  });
  it('resolves log levels with deterministic precedence and invalid env fallthrough', () => {
    expect(resolvePoLogLevel({})).toEqual({ level: 'info', source: 'default-prod' });
    expect(resolvePoLogLevel({ namedEnvironment: true })).toEqual({ level: 'debug', source: 'default-env' });
    expect(resolvePoLogLevel({ configLogLevel: 'warn', namedEnvironment: true })).toEqual({
      level: 'warn',
      source: 'config',
    });
    expect(
      resolvePoLogLevel({
        env: { PO_LOG_LEVEL: 'error' },
        configLogLevel: 'debug',
        namedEnvironment: true,
      }),
    ).toEqual({ level: 'error', source: 'env' });
    expect(
      resolvePoLogLevel({
        cliLogLevel: 'warn',
        env: { PO_LOG_LEVEL: 'error' },
        configLogLevel: 'debug',
        namedEnvironment: true,
      }),
    ).toEqual({ level: 'warn', source: 'cli' });

    // Invalid PO_LOG_LEVEL falls through cleanly while surfacing invalidEnvValue.
    expect(
      resolvePoLogLevel({
        env: { PO_LOG_LEVEL: 'noisy' },
        configLogLevel: 'warn',
      }),
    ).toEqual({ level: 'warn', source: 'config', invalidEnvValue: 'noisy' });
    expect(
      resolvePoLogLevel({
        env: { PO_LOG_LEVEL: 'noisy' },
        namedEnvironment: true,
      }),
    ).toEqual({ level: 'debug', source: 'default-env', invalidEnvValue: 'noisy' });
    expect(
      resolvePoLogLevel({
        env: { PO_LOG_LEVEL: 'noisy' },
      }),
    ).toEqual({ level: 'info', source: 'default-prod', invalidEnvValue: 'noisy' });

    // Valid CLI overrides invalid PO_LOG_LEVEL without reporting invalidEnvValue.
    expect(
      resolvePoLogLevel({
        cliLogLevel: 'debug',
        env: { PO_LOG_LEVEL: 'noisy' },
      }),
    ).toEqual({ level: 'debug', source: 'cli' });

    // Empty PO_LOG_LEVEL is ignored cleanly.
    expect(resolvePoLogLevel({ env: { PO_LOG_LEVEL: '   ' } })).toEqual({
      level: 'info',
      source: 'default-prod',
    });
  });

  it('createPoLogger drops records below minimumLevel and emits enabled ones', () => {
    const records: Array<{ level: PoEmitLogLevel; message: string; attributes?: Readonly<Record<string, unknown>> }> =
      [];
    const logger = createPoLogger('info', (level, message, attributes) => {
      records.push({ level, message, attributes });
    });

    expect(logger.minimumLevel).toBe('info');
    expect(logger.isEnabled('trace')).toBe(false);
    expect(logger.isEnabled('debug')).toBe(false);
    expect(logger.isEnabled('info')).toBe(true);
    expect(logger.isEnabled('error')).toBe(true);

    logger.trace('t');
    logger.debug('d', { k: 1 });
    logger.info('i', { k: 2 });
    logger.warn('w');
    logger.error('e', { code: 'E' });
    logger.fatal('f');

    expect(records).toEqual([
      { level: 'info', message: 'i', attributes: { k: 2 } },
      { level: 'warn', message: 'w', attributes: undefined },
      { level: 'error', message: 'e', attributes: { code: 'E' } },
      { level: 'fatal', message: 'f', attributes: undefined },
    ]);

    const silentEmit = vi.fn();
    const silent = createPoLogger('none', silentEmit);
    silent.fatal('never');
    expect(silentEmit).not.toHaveBeenCalled();
  });

  it('leveledLogger drops Effect log records before sanitizedLogger runs', () => {
    const { sanitizer, attributesSpy, errorSpy } = makeStubSanitizer();
    const received: Array<{ level: string; message: unknown }> = [];
    const inner = Logger.make<unknown, void>((options) => {
      received.push({ level: options.logLevel, message: options.message });
    });

    const wrapped = leveledLogger('info', sanitizedLogger(sanitizer, inner));
    const run = <A>(effect: Effect.Effect<A>) =>
      Effect.runSync(
        effect.pipe(
          Effect.provideService(Logger.CurrentLoggers, new Set([wrapped])),
          Effect.provideService(References.MinimumLogLevel, 'All'),
        ),
      );

    run(Effect.logTrace('t').pipe(Effect.annotateLogs({ secret: 'x' })));
    run(Effect.logDebug('d').pipe(Effect.annotateLogs({ secret: 'y' })));
    expect(received).toEqual([]);
    expect(attributesSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    run(Effect.logInfo('hello').pipe(Effect.annotateLogs({ tag: 'ok' })));
    expect(received).toEqual([{ level: 'Info', message: 'hello' }]);
    expect(attributesSpy).toHaveBeenCalledTimes(1);

    // 'none' drops even fatal records before inner.log.
    const innerNone = vi.fn();
    const noneWrapped = leveledLogger('none', Logger.make<unknown, void>(innerNone));
    Effect.runSync(
      Effect.logFatal('boom').pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set([noneWrapped])),
        Effect.provideService(References.MinimumLogLevel, 'All'),
      ),
    );
    expect(innerNone).not.toHaveBeenCalled();
  });

  it('ObservabilityLoggerLayer binds MinimumLogLevel and unified consoleLogs === true', () => {
    const makeHost = (overrides: { consoleLogs?: boolean; minimumLogLevel?: PoLogLevel }): PoHostTelemetryService => ({
      ...overrides,
      tracer: Tracer.make({ span: () => undefined as never }),
      logger: Logger.make<unknown, void>(() => undefined),
      endpointSource: 'none',
      flush: async () => undefined,
    });

    const inspect = (host: PoHostTelemetryService) =>
      Effect.runSync(
        Effect.gen(function* () {
          const minLevel = yield* References.MinimumLogLevel;
          const loggers = yield* Logger.CurrentLoggers;
          return {
            minLevel,
            hasDefaultConsole: loggers.has(Logger.defaultLogger),
            hasHostLogger: loggers.has(host.logger),
          };
        }).pipe(Effect.provide(ObservabilityLoggerLayer(host))),
      );

    expect(inspect(makeHost({}))).toEqual({
      minLevel: 'Info',
      hasDefaultConsole: false,
      hasHostLogger: true,
    });
    expect(inspect(makeHost({ consoleLogs: false, minimumLogLevel: 'warn' }))).toEqual({
      minLevel: 'Warn',
      hasDefaultConsole: false,
      hasHostLogger: true,
    });
    expect(inspect(makeHost({ consoleLogs: true, minimumLogLevel: 'debug' }))).toEqual({
      minLevel: 'Debug',
      hasDefaultConsole: true,
      hasHostLogger: true,
    });
  });

  it('ObservabilityLive exposes minimumLogLevel (default info) and isLevelEnabled', async () => {
    const { sanitizer } = makeStubSanitizer();

    const defaultService = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* HostTelemetry;
        }).pipe(
          Effect.provide(
            ObservabilityLive({
              sanitize: sanitizer,
              serviceName: 'test-service',
              endpointSource: 'none',
            }),
          ),
        ),
      ),
    );
    expect(defaultService.minimumLogLevel).toBe('info');
    expect(defaultService.isLevelEnabled?.('debug')).toBe(false);
    expect(defaultService.isLevelEnabled?.('info')).toBe(true);

    const debugService = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* HostTelemetry;
        }).pipe(
          Effect.provide(
            ObservabilityLive({
              sanitize: sanitizer,
              serviceName: 'test-service',
              endpointSource: 'none',
              minimumLogLevel: 'debug',
            }),
          ),
        ),
      ),
    );
    expect(debugService.minimumLogLevel).toBe('debug');
    expect(debugService.isLevelEnabled?.('trace')).toBe(false);
    expect(debugService.isLevelEnabled?.('debug')).toBe(true);
    expect(debugService.isLevelEnabled?.('info')).toBe(true);
  });

  it('protocolContracts createLiveValue and foldDeliveries route listener errors to optional callback, PoLogger, or Effect logger', async () => {
    const callbackErrors: unknown[] = [];
    const live = createLiveValue(0, { onListenerError: (error) => callbackErrors.push(error) });
    const seen: number[] = [];
    live.subscribe((value) => {
      if (value === 1) throw new Error('sync boom');
      seen.push(value);
    });
    live.replace(1);
    live.replace(2);
    expect(seen).toEqual([0, 2]);
    expect(callbackErrors).toHaveLength(1);
    expect((callbackErrors[0] as Error).message).toBe('sync boom');

    // PoLogger error sink
    const poLogs: Array<{ level: PoEmitLogLevel; message: string; attributes?: Readonly<Record<string, unknown>> }> =
      [];
    const poLogger = createPoLogger('error', (level, message, attributes) => {
      poLogs.push({ level, message, attributes });
    });
    const asyncDeliver = foldDeliveries<number>(async (value) => {
      if (value === 1) throw new Error('async boom');
    }, poLogger);
    asyncDeliver(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(poLogs).toHaveLength(1);
    expect(poLogs[0]?.level).toBe('error');
    expect(poLogs[0]?.message).toBe('A live value listener failed');

    // Effect Logger error sink
    const effectLogs: Array<{ level: string; message: unknown }> = [];
    const effectLogger = Logger.make<unknown, void>((options) => {
      effectLogs.push({ level: options.logLevel, message: options.message });
    });
    const effectDeliver = foldDeliveries<number>(() => {
      throw new Error('effect boom');
    }, effectLogger);
    effectDeliver(1);
    expect(effectLogs).toHaveLength(1);
    expect(effectLogs[0]?.level).toBe('Error');

    // Default (no error handler) does not throw or write to console.error
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const silentDeliver = foldDeliveries<number>(() => {
        throw new Error('silent boom');
      });
      expect(() => silentDeliver(1)).not.toThrow();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
