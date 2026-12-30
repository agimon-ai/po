import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createCodeReviewChannel } from '../../../services/codeReviewChannel';

export default defineChannel(Effect.sync(() => createCodeReviewChannel()));
