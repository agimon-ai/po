import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { AuthorToolMessage } from './_components/AuthorToolMessage.native';
import { nativeAuthorToolTab } from './_lib/authorToolFile.native';

export default defineToolRenderer({
  tools: ['open_authoring_file'],
  message: AuthorToolMessage,
  completionTab: ({ sessionId, result }) => nativeAuthorToolTab(sessionId, result),
});
