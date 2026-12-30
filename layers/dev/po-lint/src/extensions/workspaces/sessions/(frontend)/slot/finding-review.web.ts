import { defineSlotFile } from '@agimon-ai/po-core/web';

import { findingReviewSlot } from '../_lib/findingReview';

/** Typed data slot for plugins that can show a finding's file in a fuller review. */
export default defineSlotFile(findingReviewSlot);
