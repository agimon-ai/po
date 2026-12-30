import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ReviewRuntime } from '../_lib/reviewRuntime';

export default defineHook(
  Effect.map(ReviewRuntime, (root) => ({
    ...root.sessionStartHook,
    name: 'review-code-lint-notice',
    description: 'Advises how to enable the coding layer when code-lint config exists without @agimon-ai/po-lint.',
  })),
);
