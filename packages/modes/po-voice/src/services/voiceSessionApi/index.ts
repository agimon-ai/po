import type { PoConfig } from '@agimon-ai/po-config';
import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Check } from 'typebox/value';

import { voiceDictationAck } from '../../schemas/voiceControl';
import { VOICE_MEDIA_API_BASE_PATH, VOICE_MEDIA_ROUTES } from '../../types/clientMedia';
import { MANUAL_TRANSCRIPTION_ROUTE, type IManualTranscriptionService } from '../../types/manualTranscription';
import { REALTIME_ROUTES } from '../../types/realtime';
import {
  createApi as createVoiceMediaPackageApi,
  createVoiceMediaApi,
  voiceMediaRegistration,
  type VoiceMediaApiOptions,
} from '../clientMediaApi';
import type { VoiceInfrastructureRuntime } from '../infrastructure';
import { ManualTranscriptionApi } from '../manualTranscriptionApi';
import type { VoiceServer } from '../voiceServer';
import type { WhisperRuntime } from '../whisper';
import { defaultTranscription } from './sync';

export interface VoiceSessionApiOptions extends VoiceMediaApiOptions {
  roleSignal?: () => AbortSignal;
  manualTranscription?: IManualTranscriptionService;
  projectRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  load?: () => PoConfig | undefined;
  homeDirectory?: string;
  /** Admitted host filesystem for default transcription. */
  fileSystem?: FileSystem;
  whisperRuntime?: WhisperRuntime;
  infrastructureRuntime?: VoiceInfrastructureRuntime;
  media?: PoApiHandler;
  voice?: Pick<VoiceServer, 'dictation' | 'retire'>;
}

class VoiceSessionApi implements PoApiHandler {
  private readonly manual: ManualTranscriptionApi;

  public constructor(
    private readonly media: PoApiHandler,
    service: IManualTranscriptionService,
    private readonly voice?: Pick<VoiceServer, 'dictation' | 'retire'>,
    private readonly roleSignal?: () => AbortSignal,
  ) {
    this.manual = new ManualTranscriptionApi(service, roleSignal);
  }

  private retiring = false;
  public retire(): Promise<void> {
    this.retiring = true;
    this.manual.close();
    return this.voice?.retire() ?? Promise.resolve();
  }

  public fetch(...args: Parameters<PoApiHandler['fetch']>): Response | Promise<Response> {
    const [request] = args;
    const path = new URL(request.url).pathname;
    if (
      this.retiring &&
      !(
        request.method === 'POST' &&
        (path === VOICE_MEDIA_ROUTES.clientDeviceReleased || path === REALTIME_ROUTES.clientState)
      )
    )
      return new Response(null, { status: 503 });
    if (path === MANUAL_TRANSCRIPTION_ROUTE) return this.manual.fetch(request);
    const role = this.roleSignal?.();
    if (role?.aborted) return new Response(null, { status: 503 });
    if (path === VOICE_MEDIA_ROUTES.clientDictationAck && request.method === 'POST') {
      return request.json().then(
        (ack: unknown) => {
          if (role?.aborted) return new Response(null, { status: 503 });
          const registration = voiceMediaRegistration(request, args[2]);
          if (
            !this.retiring &&
            registration &&
            Check(voiceDictationAck, ack) &&
            this.voice?.dictation.acknowledge(registration, ack)
          )
            return new Response(null, { status: 204 });
          return new Response(null, { status: 409 });
        },
        () => new Response(null, { status: 400 }),
      );
    }
    const response = this.media.fetch(...args);
    if (!role || response instanceof Response) return response;
    return response.then((result) => (role.aborted ? new Response(null, { status: 503 }) : result));
  }

  public close(): void {
    this.manual.close();
    this.media.close();
  }
}

export function createVoiceSessionApi(options: VoiceSessionApiOptions): PoApiHandler {
  const {
    manualTranscription,
    roleSignal,
    projectRoot,
    homeDirectory,
    fileSystem,
    whisperRuntime,
    infrastructureRuntime,
    environment,
    load,
    media,
    voice,
    ...mediaOptions
  } = options;
  if (!manualTranscription && projectRoot === undefined)
    throw new Error('Voice transcription requires the session working directory.');
  return new VoiceSessionApi(
    media ?? createVoiceMediaApi(mediaOptions),
    manualTranscription ??
      defaultTranscription(
        projectRoot!,
        homeDirectory,
        fileSystem,
        environment,
        load,
        whisperRuntime,
        infrastructureRuntime,
      ),
    voice,
    roleSignal,
  );
}

/** Standalone package API over an admitted host filesystem, which `PoApiContext` does not carry. */
export function createApi(
  fileSystem: FileSystem,
  load?: () => PoConfig | undefined,
  whisperRuntime?: WhisperRuntime,
): PoApi {
  const voiceMediaApi = createVoiceMediaPackageApi(fileSystem);
  return {
    basePath: VOICE_MEDIA_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      // One server hosts many sessions, so its own directory is never a session's project.
      if (context.cwd === undefined) throw new Error('Voice transcription requires the session working directory.');
      return new VoiceSessionApi(
        voiceMediaApi.start(context),
        defaultTranscription(context.cwd, context.homeDirectory, fileSystem, context.environment, load, whisperRuntime),
      );
    },
  };
}
