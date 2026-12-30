import { PO_LINT_REVIEW_CONTRACT } from '@agimon-ai/po-core/lintReview';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { BROWSE_CONTRACT } from '../../../../schemas/contracts';

// Holds the session until both services the smoke hook reads are bound.
export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-test-hook-browse/session',
  inject: [BROWSE_CONTRACT, PO_LINT_REVIEW_CONTRACT],
});
