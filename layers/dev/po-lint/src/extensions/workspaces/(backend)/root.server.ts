import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { LINT_STATE_CONTRACT } from '../../../schemas/contracts';
import { createReviewState } from '../../../services/reviewState';

/** The workspace review state every session review ledger attaches to, published as `po/lint`. */
export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-lint/workspace',
  exclusive: false,
  services: [
    defineService(
      LINT_STATE_CONTRACT,
      Effect.acquireRelease(Effect.sync(createReviewState), (state) => Effect.sync(() => state.dispose())),
    ),
  ],
});
