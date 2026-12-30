import { PO_PAGE_CAPTURE_SERVICE, type PoPageCaptureService } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

/**
 * This session's `po/page-capture`, so Infinite Canvas can export boards to PNG without Po Desktop. po-core's
 * `PO_PAGE_CAPTURE_CONTRACT` declares the host scope, which a session cannot provide; this key keeps the
 * session scope the story browser is bound at.
 */
export const PO_PAGE_CAPTURE_CONTRACT = defineServiceContract<PoPageCaptureService>()(PO_PAGE_CAPTURE_SERVICE, {
  scope: 'session',
  description: 'Renders offline HTML to a PNG with the shared story browser.',
});
