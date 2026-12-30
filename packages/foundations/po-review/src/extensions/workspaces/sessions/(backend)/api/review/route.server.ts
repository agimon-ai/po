import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createReviewEscalationApi } from '../../../../../../services/reviewEscalationApi';
import { ReviewRuntime } from '../../_lib/reviewRuntime';

/** Mounts the session's `review` API: the Review tab's guidance, accept, undo and requests. */
export default defineRoute(Effect.map(ReviewRuntime, (runtime) => createReviewEscalationApi(() => runtime.escalation)));
