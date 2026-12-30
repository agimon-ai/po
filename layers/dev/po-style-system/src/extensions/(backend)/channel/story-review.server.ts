import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createStoryReviewChannel } from '../../../services/storyReviewApi/channel';

export default defineChannel(Effect.sync(createStoryReviewChannel));
