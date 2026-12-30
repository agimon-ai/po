import type { PoApi } from '@agimon-ai/po-core/packageApi';

import type { GlobalLiveHostVoice } from '../../../services/globalLiveCompanion/type';
import type { VoicePeerRelayState } from '../../../services/voicePeerRelay';

/** The global root's id, the same on Node and Edge. */
export const VOICE_GLOBAL_ROOT_ID = '@agimon-ai/po-voice/global';

/** What the global Voice root shares with every level beneath it. */
export interface VoiceGlobalRoot {
  /** Paired-peer brokers, bindings and session owners, shared by every session root of this build. */
  readonly relay: VoicePeerRelayState;
  readonly voiceApi?: PoApi;
  readonly mediaApi?: PoApi;
  /** The host-wide Live companion; only a root built at the global level owns one. */
  readonly companion?: GlobalLiveHostVoice;
}
