import { PO_CONFIG_CONTRACT, type PoConfig, type PoConfigContext } from '@agimon-ai/po-config';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { PO_MODE_CATALOG_CONTRACT, registerServerModes } from '@agimon-ai/po-mode';
import { Effect } from 'effect';

import { VOICE_API_BASE_PATH } from '../../../../../constants/voice';
import { registerVoicePeerBroker, type VoicePeerRelayState } from '../../../../../services/voicePeerRelay';
import type { VoiceServer } from '../../../../../services/voiceServer';

const SOURCE = '@agimon-ai/po-voice';

/** The session root's value: the Voice server plus its two APIs, named so each route mounts one by identity. */
export interface VoiceSessionRoot extends VoiceServer {
  readonly voiceApi: PoApi;
  readonly mediaApi: PoApi;
}

/** Session settings, read through the bound configuration service while one is bound. */
export function followSettings(scope: Pick<PoServerScopeService, 'follow'>) {
  let settings: (() => PoConfigContext['settings']) | undefined;
  const stop = scope.follow(PO_CONFIG_CONTRACT, (config) => {
    settings = () => config.getSnapshot().settings;
    return () => {
      settings = undefined;
    };
  });
  const snapshot = () => (settings ? (structuredClone(settings()) as PoConfig) : undefined);
  const read = (): PoConfig => {
    const config = snapshot();
    if (!config) throw new Error('Voice requires injected session configuration.');
    return config;
  };
  return { read, snapshot, stop };
}

/** Registers the Voice mode with the session catalog while one is bound; the registration ends with it. */
function followModes(
  scope: Pick<PoServerScopeService, 'follow'>,
  agent: PoHeadlessHostService,
  voice: VoiceServer,
  onNotice: (message: string) => void,
) {
  return scope.follow(PO_MODE_CATALOG_CONTRACT, (catalog) => {
    try {
      return registerServerModes(agent, catalog, [voice.mode], SOURCE);
    } catch (error) {
      // A refused mode registration leaves the rest of Voice running; the host hears why.
      onNotice(`Voice mode registration failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  });
}

/**
 * Binds a built Voice server to its session: modes, locale, voice tools, Live, and the paired-peer broker,
 * then starts it. Every binding and the server itself are released when the root's scope closes.
 */
export const mountVoiceSession = (input: {
  readonly agent: PoHeadlessHostService;
  readonly scope: PoServerScopeService;
  readonly relay: VoicePeerRelayState;
  readonly instrument: (api: PoApi) => PoApi;
  readonly broker: PoApiHandler;
  readonly voice: VoiceServer;
  readonly mediaApi: PoApi;
  readonly onNotice: (message: string) => void;
}) =>
  Effect.gen(function* () {
    const { agent, scope, relay, broker, voice, instrument, onNotice } = input;
    const api = voice.api.find((api) => api.basePath === VOICE_API_BASE_PATH);
    if (api === undefined) throw new Error('Voice server did not provide its session API.');
    const voiceApi = instrument(api);
    const mediaApi = instrument(input.mediaApi);
    const stopModes = followModes(scope, agent, voice, onNotice);
    yield* Effect.addFinalizer(() => Effect.sync(stopModes));
    yield* voice.mount(scope);
    const unregisterBroker = registerVoicePeerBroker(relay, agent.context.sessionId, broker);
    yield* Effect.addFinalizer(() => Effect.sync(unregisterBroker));
    voice.start();
    return {
      ...voice,
      api: [...voice.api.map((entry) => (entry === api ? voiceApi : entry)), mediaApi],
      voiceApi,
      mediaApi,
    } satisfies VoiceSessionRoot;
  });
