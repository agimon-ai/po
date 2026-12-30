import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_HOST_MEDIA_RELEASE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { borrowVoiceTelemetry } from '../../../(backend)/_lib/telemetry';
import globalRoot from '../../../(backend)/root.server.edge';
import { VOICE_SPEECH_CONTRACT } from '../../../../schemas/contracts';
import { VoiceMediaBroker } from '../../../../services/clientMediaApi';
import { createVoiceServer } from '../../../../services/voiceServer';
import { createVoiceSessionApi } from '../../../../services/voiceSessionApi';
import { VOICE_MEDIA_API_BASE_PATH } from '../../../../types/clientMedia';
import { followSettings, mountVoiceSession, type VoiceSessionRoot } from './_lib/session';

/** The edge session root: browser dictation and narration through the injected speech service, no Live. */
export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const mediaRelease = yield* PO_HOST_MEDIA_RELEASE_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const speech = yield* VOICE_SPEECH_CONTRACT;
    const { relay } = yield* globalRoot.tag;
    const { directEvents, homeDirectory, sessionId, internalToken, hubToken } = host.context;
    if (!directEvents || !homeDirectory) throw new Error('Voice requires a media event bus and server home.');
    const settings = yield* Effect.acquireRelease(
      Effect.sync(() => followSettings(scope)),
      ({ stop }) => Effect.sync(stop),
    );
    const broker = new VoiceMediaBroker({
      requireRegistration: true,
      roleSignal: speech.roleSignal,
      mediaRelease,
      directEvents,
      sessionId,
      internalToken,
      hubToken,
      mediaArbitration: host.context.mediaArbitration,
      sessionOwners: relay.sessionOwners,
      resolveDeviceName: async (deviceId) => (await host.context.clientDevices?.get(deviceId))?.deviceName,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => broker.close()));
    const { sink, instrument, logger } = yield* borrowVoiceTelemetry;
    const voice = createVoiceServer(
      agent,
      broker,
      homeDirectory,
      undefined,
      undefined,
      undefined,
      settings.read,
      speech,
      undefined,
      scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT),
      sink,
      directEvents,
      mediaRelease,
      undefined,
      host.context.publishVoicePresence ? (presence) => host.context.publishVoicePresence?.(presence) : undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      logger,
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => voice.close()));
    const sessionMedia = createVoiceSessionApi({
      directEvents,
      media: broker,
      voice,
      manualTranscription: speech.transcription,
      roleSignal: speech.roleSignal,
    });
    const mediaApi: PoApi = { basePath: VOICE_MEDIA_API_BASE_PATH, start: () => sessionMedia };
    const value: VoiceSessionRoot = yield* mountVoiceSession({
      agent,
      scope,
      relay,
      broker: sessionMedia,
      voice,
      mediaApi,
      instrument,
      onNotice: (message) => host.context.onNotice(message),
    });
    return value;
  }),
  {
    exclusive: true,
    enforcesMediaReleaseObligations: true,
    id: '@agimon-ai/po-voice/session',
    inject: [PoHeadlessHost, PO_HOST_MEDIA_RELEASE_CONTRACT, VOICE_SPEECH_CONTRACT],
  },
);
