/** The frame type the session publishes, the hub relays, and the web plugin claims. */
export const CODE_REVIEW_CHANNEL = 'lint_review';

/** Custom message types: the model reads the text, the transcript shows the one-line notice. */
export const REVIEW_MESSAGE_TYPE = 'po-lint/review';
export const REQUEST_MESSAGE_TYPE = 'po-lint/request';

/** Shared byte bound for review content, version hashing, and finding-line validation. */
export const MAX_FILE_SIZE_BYTES = 256 * 1024;

/** Findings published to the cockpit per session; the oldest past this stay in review state only. */
export const MAX_PUBLISHED_FINDINGS = 200;
