import type { PoConfig } from '@agimon-ai/po-config';
import { resolveVoiceConfig } from '@agimon-ai/po-config';
import { Cache, Effect } from 'effect';

import { ExecutableResolver, SessionProcessSpawner, type VoiceInfrastructureRuntime } from '../infrastructure';
import {
  MlxWhisperAdapter,
  OpenAiWhisperAdapter,
  TranscriberRegistry,
  WhisperCppAdapter,
  type WhisperRuntime,
} from '../whisper';

type Environment = Readonly<Record<string, string | undefined>> | undefined;

function createAdapters(
  environment: Environment,
  whisperRuntime?: WhisperRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
) {
  const executables = new ExecutableResolver(environment?.PATH, infrastructureRuntime?.spoolFiles);
  const spawner = new SessionProcessSpawner(environment, infrastructureRuntime?.spawnExtendedProcess);
  const registry = new TranscriberRegistry(
    new WhisperCppAdapter(executables, spawner, whisperRuntime),
    new OpenAiWhisperAdapter(executables, spawner, whisperRuntime),
    new MlxWhisperAdapter(executables, spawner, whisperRuntime),
  );
  return { executables, registry };
}

function failure(error: unknown) {
  return { configured: true, transcription: false, error: error instanceof Error ? error.message : String(error) };
}

/** Reuse only the stateless adapters. Selection and executable checks always run again. */
function createVoiceProbe(
  environment: Environment,
  whisperRuntime?: WhisperRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
) {
  let adapters: ReturnType<typeof createAdapters> | undefined;
  return (settings: PoConfig) => {
    try {
      const voice = settings.voice;
      if (!voice)
        return {
          configured: false,
          transcription: false,
          error: 'Configure Voice in settings before starting capture.',
        };
      const config = resolveVoiceConfig(voice);
      const { executables, registry } = (adapters ??= createAdapters(
        environment,
        whisperRuntime,
        infrastructureRuntime,
      ));
      const selected = registry.select(config);
      executables.resolve(config.recorder.binary, 'ffmpeg');
      return {
        configured: true,
        transcription: true,
        engine: selected.adapter.engine,
        mode: voice.mode ?? 'legacy',
        correctionModel: config.autoCapture?.model,
      };
    } catch (error) {
      return failure(error);
    }
  };
}

export function createVoiceReadiness(
  environment: Environment,
  signal: AbortSignal,
  snapshot: (signal: AbortSignal) => PoConfig | Promise<PoConfig>,
  whisperRuntime?: WhisperRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
) {
  const probe = createVoiceProbe(environment, whisperRuntime, infrastructureRuntime);
  const check = () =>
    Effect.promise(async () => {
      try {
        // Let concurrent requests join before probing synchronous session settings.
        await Promise.resolve();
        signal.throwIfAborted();
        const effective = await snapshot(signal);
        signal.throwIfAborted();
        return probe(effective);
      } catch (error) {
        return failure(error);
      }
    });
  const pending = Effect.runSync(Cache.make({ capacity: 1, timeToLive: 0, lookup: check }));
  return async () => {
    signal.throwIfAborted();
    const result = await Effect.runPromise(Cache.get(pending, 'readiness'), { signal });
    signal.throwIfAborted();
    return result;
  };
}
