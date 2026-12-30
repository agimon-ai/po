import { defineChannelFile } from '@agimon-ai/po-core/native';

import { nativeVoiceOwnershipChannel } from '../_lib/nativeVoiceWakeStore.native';

/** Ownership snapshots retain their protocol parser; native retains source-session ownership without a browser page lease. */
export default defineChannelFile(nativeVoiceOwnershipChannel);
