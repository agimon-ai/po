import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import createBrowseLiveFrameChannel from './_lib/browse-live-frame.server';

// One channel per mount: it keeps per-connection targeted live-frame subscriptions.
export default defineChannel(Effect.sync(() => createBrowseLiveFrameChannel()));
