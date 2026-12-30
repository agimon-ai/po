import { defineChannelFile } from '@agimon-ai/po-core/web';

import { canvasChangedChannel } from '../_lib/canvasChangedStore';

/** Saved-board announcements, so an open board reloads or offers to. */
export default defineChannelFile(canvasChangedChannel);
