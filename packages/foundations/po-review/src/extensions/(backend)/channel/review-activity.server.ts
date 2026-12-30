import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createReviewActivityChannel } from '../../../services/reviewChannel';

export default defineChannel(Effect.sync(() => createReviewActivityChannel()));
