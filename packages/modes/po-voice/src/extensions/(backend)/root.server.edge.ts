import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_HOST_MEDIA_RELEASE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Path, Effect } from 'effect';

import {
  createVoiceMediaWakeChannel,
  createVoiceOwnershipChannel,
  createVoiceReceiptChannel,
} from '../../services/voiceMediaHubChannel';
import { createVoicePeerRelayState } from '../../services/voicePeerRelay';
import { VOICE_GLOBAL_ROOT_ID, type VoiceGlobalRoot } from './_lib/globalRoot';

/** The edge global root: the shared relay and, at the global level, the wake and ownership channels. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const mediaRelease = yield* PO_HOST_MEDIA_RELEASE_CONTRACT;
    const relay = createVoicePeerRelayState(yield* Path.Path);
    const local: VoiceGlobalRoot = { relay };
    if (host.scope !== 'host') return local;
    for (const channel of [
      createVoiceMediaWakeChannel(),
      createVoiceReceiptChannel(),
      createVoiceOwnershipChannel(
        relay.authority.path,
        undefined,
        undefined,
        undefined,
        undefined,
        relay,
        mediaRelease,
      ),
    ]) {
      const registration = host.registerChannel(channel);
      yield* Effect.addFinalizer(() => Effect.sync(() => registration.dispose()));
      if (!registration.mounted) {
        throw new Error('Voice could not claim its hub channel.');
      }
    }
    return local;
  }),
  {
    exclusive: true,
    enforcesMediaReleaseObligations: true,
    id: VOICE_GLOBAL_ROOT_ID,
    inject: [PO_HOST_MEDIA_RELEASE_CONTRACT],
  },
);
