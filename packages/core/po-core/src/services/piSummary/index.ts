import { convertToLlm, DEFAULT_COMPACTION_SETTINGS, serializeConversation } from '@earendil-works/pi-coding-agent';

import { createSummarizer } from './summary';

export const summarize = createSummarizer(
  (messages) => serializeConversation(convertToLlm(messages)),
  DEFAULT_COMPACTION_SETTINGS.reserveTokens,
);
