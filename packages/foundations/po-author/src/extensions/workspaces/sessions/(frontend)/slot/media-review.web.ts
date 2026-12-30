import { defineSlotFile } from '@agimon-ai/po-core/web';
import { markdownMediaReviewSlot } from '@agimon-ai/po-web-components/markdownMediaSlot';

/** Any Markdown host reads this through `markdownMediaReview` to annotate an opened picture. */
export default defineSlotFile(markdownMediaReviewSlot);
