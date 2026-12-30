import { Context, Logger, References } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createVoiceFrontendLogger } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceLogger';
import { NarrationPlaybackCoordinator } from '../src/services/narration';
import {
  createEffectVoiceLogger,
  createVoiceLogger,
  fromEffectLogLevel,
  isVoiceLogLevelEnabled,
  parseVoiceLogLevel,
  toEffectLogLevel,
} from '../src/services/voiceLogger';
import { VoiceWorkerSupervisor, type VoiceWorkerHandle } from '../src/services/voiceWorkerSupervisor';
import type { ITtsAdapter } from '../src/types';

describe('voiceLogger', () => {
  it('parses canonical tokens and aliases case-insensitively and gates by rank', () => {
    expect(parseVoiceLogLevel('DEBUG')).toBe('debug');
    expect(parseVoiceLogLevel('warning')).toBe('warn');
    expect(parseVoiceLogLevel('off')).toBe('none');
    expect(parseVoiceLogLevel('silent')).toBe('none');
    expect(parseVoiceLogLevel('all')).toBe('trace');
    expect(parseVoiceLogLevel('bogus')).toBeUndefined();

    expect(isVoiceLogLevelEnabled('debug', 'info')).toBe(false);
    expect(isVoiceLogLevelEnabled('info', 'info')).toBe(true);
    expect(isVoiceLogLevelEnabled('error', 'none')).toBe(false);

    expect(fromEffectLogLevel('Debug')).toBe('debug');
    expect(fromEffectLogLevel('All')).toBe('trace');
    expect(toEffectLogLevel('warn')).toBe('Warn');
    expect(toEffectLogLevel('none')).toBe('None');
  });

  it('pre-gates createVoiceLogger and createEffectVoiceLogger before invoking emit', () => {
    const emitted: Array<[string, string]> = [];
    const logger = createVoiceLogger('warn', (level, message) => {
      emitted.push([level, message]);
    });
    logger.trace('t');
    logger.debug('d');
    logger.info('i');
    logger.warn('w');
    logger.error('e');
    logger.fatal('f');
    expect(emitted).toEqual([
      ['warn', 'w'],
      ['error', 'e'],
      ['fatal', 'f'],
    ]);

    const effectCalls = vi.fn();
    const effectLogger = Logger.make(({ logLevel, message, fiber }) =>
      effectCalls(logLevel, String(message), fiber.getRef(References.CurrentLogAnnotations)),
    );
    const logContext = Context.make(Logger.CurrentLoggers, new Set([effectLogger])).pipe(
      Context.add(References.MinimumLogLevel, 'Info'),
    );
    const bound = createEffectVoiceLogger(logContext, 'Info');
    bound.debug('dropped', { stage: 'admission' });
    bound.warn('kept', { code: 'malformed_event' });
    expect(effectCalls).toHaveBeenCalledExactlyOnceWith('Warn', 'kept', { code: 'malformed_event' });
  });

  it('pre-gates frontend logger at info and suppresses all logs at none', () => {
    const sink = vi.fn();
    const prod = createVoiceFrontendLogger('info', sink);
    prod.debug('ignored');
    prod.warn('shown', 'NotAllowedError');
    expect(sink).toHaveBeenCalledExactlyOnceWith('warn', 'shown', 'NotAllowedError');

    const silent = createVoiceFrontendLogger('none', sink);
    silent.error('suppressed');
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it('routes VoiceWorkerSupervisor and NarrationPlaybackCoordinator warnings through an injected VoiceLogger', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const emitted: Array<[string, string]> = [];
    const customLogger = createVoiceLogger('warn', (level, message) => {
      emitted.push([level, message]);
    });
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const worker: VoiceWorkerHandle = {
      postMessage: () => undefined,
      on(event, listener) {
        const list = listeners.get(event) ?? [];
        list.push(listener as (...args: unknown[]) => void);
        listeners.set(event, list);
        return this;
      },
      terminate: async () => 0,
      unref: () => undefined,
    };
    const supervisor = new VoiceWorkerSupervisor({
      createWorker: () => worker,
      onEvent: () => undefined,
      canRestart: () => false,
      logger: customLogger,
    });
    try {
      supervisor.start();
      for (const listener of listeners.get('message') ?? []) listener({ kind: 'invalid' });
      expect(emitted).toContainEqual(['warn', 'Voice worker supervision error: malformed_event.']);
      expect(warnSpy).not.toHaveBeenCalled();
      await supervisor.stop();

      const adapter: ITtsAdapter = {
        preflight: () => undefined,
        speak: (request) => {
          const reference = { id: request.id, kind: request.kind, text: request.text, startedAt: request.id };
          return {
            reference,
            completion: Promise.resolve({
              outcome: 'completed' as const,
              reference,
              process: { code: 0, stdout: '', stderr: '' },
            }),
            stop: async () => undefined,
            abort: async () => undefined,
          };
        },
      };
      const coordinator = new NarrationPlaybackCoordinator(
        adapter,
        () => {
          throw new Error('observer fail');
        },
        () => {
          throw new Error('error observer fail');
        },
        customLogger,
      );
      await coordinator.enqueue({ kind: 'final', text: 'Hi.', config: { engine: 'macos-say' } });
      expect(emitted.some(([, msg]) => msg.includes('observer error reporting failed'))).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
