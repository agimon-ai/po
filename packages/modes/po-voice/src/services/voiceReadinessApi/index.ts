import type { PoConfig } from '@agimon-ai/po-config';
import type { PoApi } from '@agimon-ai/po-core/packageApi';

import { VOICE_API_BASE_PATH } from '../../constants/voice';
import { createVoiceReadiness } from '../../services/voiceReadiness';
import type { VoiceInfrastructureRuntime } from '../infrastructure';
import { createVoicePeerRelayApi, type VoicePeerRelayState } from '../voicePeerRelay';
import type { WhisperRuntime } from '../whisper';

export function createVoiceReadinessApi(
  state: VoicePeerRelayState,
  hostSettings: (signal: AbortSignal) => Promise<PoConfig>,
  whisperRuntime?: WhisperRuntime,
  infrastructureRuntime?: VoiceInfrastructureRuntime,
): PoApi {
  return {
    basePath: VOICE_API_BASE_PATH,
    start(context) {
      if (!context.homeDirectory) throw new Error('Voice readiness requires the configured server home.');
      const lifetime = new AbortController();
      const readiness = createVoiceReadiness(
        context.environment,
        lifetime.signal,
        hostSettings,
        whisperRuntime,
        infrastructureRuntime,
      );
      const relay = createVoicePeerRelayApi(state).start(context);
      return {
        async fetch(request, ...authority) {
          const url = new URL(request.url);
          if (request.method === 'GET' && url.pathname === '/readiness') return Response.json(await readiness());
          return relay.fetch(request, ...authority);
        },
        close() {
          lifetime.abort();
          relay.close();
        },
      };
    },
  };
}
