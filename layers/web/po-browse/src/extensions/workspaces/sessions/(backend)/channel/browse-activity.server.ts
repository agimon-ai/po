import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import createBrowseActivityChannel from './_lib/browse-activity.server';

// One channel per mount: it keeps per-session poll state.
export default defineChannel(Effect.sync(() => createBrowseActivityChannel()));
