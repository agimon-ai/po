import { defineUserMessageAction } from '@agimon-ai/po-core/web';
import { BookmarkPlusIcon } from '@agimon-ai/po-web-components';

import { requestMessagePromptDraft } from '../_lib/messagePromptDraft';
export default defineUserMessageAction({
  label: 'Save as prompt',
  translateLabel: (t) => t('prompts.ui.saveAsPrompt', 'Save as prompt'),
  icon: BookmarkPlusIcon,
  order: 40,
  run: requestMessagePromptDraft,
});
