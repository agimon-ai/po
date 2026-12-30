import type { ResolvedVoiceConfig } from '@agimon-ai/po-config/types';

import { type VoiceDependencies } from '../../types';
import { ClientPcmAudioRecorder, ClientTtsAdapter, voiceMediaHostConnection } from '../clientMedia';
import {
  ExecutableResolver,
  FfmpegAudioRecorder,
  FfmpegPcmAudioRecorder,
  MacOsSayPcmSynthesizer,
  MacOsSayTtsAdapter,
  PcmWavAnalyzer,
  SessionBinaryProcessSpawner,
  SessionProcessSpawner,
  SystemClock,
  type VoiceInfrastructureRuntime,
} from '../infrastructure';
import { PiVoiceConfigService, type PiVoiceSettings, type VoiceConfigRuntime } from '../voiceConfig';
import type { VoiceWorkerAutoCaptureTelemetrySink } from '../voiceWorkerAutoCaptureController';
import {
  type SessionControllerHarnessOptions,
  type SessionControllerPath,
  type VoiceWorkerSessionClientFactory,
  VoiceWorkerSessionController,
} from '../voiceWorkerSessionController';
import {
  MlxWhisperAdapter,
  OpenAiWhisperAdapter,
  TranscriberRegistry,
  WhisperCppAdapter,
  type WhisperRuntime,
} from '../whisper';

export interface VoiceSessionControllerRuntime {
  readonly clientFactory?: VoiceWorkerSessionClientFactory;
  readonly loadConfig?: () => ResolvedVoiceConfig;
  readonly spoolDirectory?: string;
  readonly path?: SessionControllerPath;
  readonly harness?: SessionControllerHarnessOptions;
  readonly telemetry?: VoiceWorkerAutoCaptureTelemetrySink;
}

export function createVoiceDependencies(
  overrides: Partial<VoiceDependencies> = {},
  environment: Readonly<Record<string, string | undefined>> = {},
  settings?: PiVoiceSettings,
  whisperRuntime?: WhisperRuntime,
  voiceConfigRuntime?: VoiceConfigRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
  sessionControllerRuntime?: VoiceSessionControllerRuntime,
): VoiceDependencies {
  const clock = overrides.clock ?? new SystemClock();
  const executables =
    overrides.executables ?? new ExecutableResolver(environment.PATH, infrastructureRuntime?.spoolFiles);
  const spawner =
    overrides.spawner ?? new SessionProcessSpawner(environment, infrastructureRuntime?.spawnExtendedProcess);
  const binarySpawner =
    overrides.binarySpawner ??
    new SessionBinaryProcessSpawner(environment, infrastructureRuntime?.spawnExtendedProcess);
  const clientMedia = voiceMediaHostConnection(overrides.clientMedia);

  const configs = overrides.configs ?? new PiVoiceConfigService(environment, settings, voiceConfigRuntime);
  const whisperCpp = overrides.whisperCpp ?? new WhisperCppAdapter(executables, spawner, whisperRuntime);
  const openAiWhisper = overrides.openAiWhisper ?? new OpenAiWhisperAdapter(executables, spawner, whisperRuntime);
  const mlxWhisper = overrides.mlxWhisper ?? new MlxWhisperAdapter(executables, spawner, whisperRuntime);
  const registry = overrides.registry ?? new TranscriberRegistry(whisperCpp, openAiWhisper, mlxWhisper);

  return {
    ...(clientMedia === undefined ? {} : { clientMedia }),
    clock,
    executables,
    spawner,
    binarySpawner,
    configs,
    recorder:
      overrides.recorder ??
      new FfmpegAudioRecorder(executables, spawner, clock, {
        platform: infrastructureRuntime?.platform,
        files: infrastructureRuntime?.spoolFiles,
      }),
    pcmRecorder:
      overrides.pcmRecorder ??
      (clientMedia
        ? new ClientPcmAudioRecorder(clientMedia)
        : new FfmpegPcmAudioRecorder(executables, binarySpawner, clock, infrastructureRuntime?.platform)),
    tts:
      overrides.tts ??
      (clientMedia
        ? new ClientTtsAdapter(
            clientMedia,
            clock,
            new MacOsSayPcmSynthesizer(executables, binarySpawner, infrastructureRuntime?.spoolFiles),
          )
        : new MacOsSayTtsAdapter(executables, binarySpawner, clock, infrastructureRuntime?.platform)),
    analyzer: overrides.analyzer ?? new PcmWavAnalyzer(infrastructureRuntime?.spoolFiles),
    whisperCpp,
    openAiWhisper,
    mlxWhisper,
    registry,
    sessionController:
      overrides.sessionController ??
      new VoiceWorkerSessionController(configs, clock, sessionControllerRuntime?.clientFactory, {
        environment,
        ...(sessionControllerRuntime?.loadConfig ? { loadConfig: sessionControllerRuntime.loadConfig } : {}),
        ...(sessionControllerRuntime?.spoolDirectory === undefined
          ? {}
          : { spoolDirectory: sessionControllerRuntime.spoolDirectory }),
        ...((sessionControllerRuntime?.path ?? sessionControllerRuntime?.harness?.path ?? voiceConfigRuntime?.path)
          ? {
              path:
                sessionControllerRuntime?.path ?? sessionControllerRuntime?.harness?.path ?? voiceConfigRuntime?.path,
            }
          : {}),
        ...(sessionControllerRuntime?.harness ? { harness: sessionControllerRuntime.harness } : {}),
        ...(sessionControllerRuntime?.telemetry ? { telemetry: sessionControllerRuntime.telemetry } : {}),
      }),
  };
}
