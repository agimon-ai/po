import { defineChannelFile } from '@agimon-ai/po-core/native';

import { canvasNativeChangedChannel } from '../_lib/canvasChangedStore.native';

/** Saved-board announcements, so an open phone board reloads or asks to. */
export default defineChannelFile(canvasNativeChangedChannel);
