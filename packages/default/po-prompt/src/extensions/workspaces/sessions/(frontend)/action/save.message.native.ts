import { defineUserMessageAction } from '@agimon-ai/po-core/native';

import { requestMessagePromptDraft } from '../_lib/messagePromptDraft.native';

/** The web action without its icon: the phone draws its own row for a message action. */
export default defineUserMessageAction({
  label: 'Save as prompt',
  translateLabel: (t) => t('prompts.ui.saveAsPrompt', 'Save as prompt'),
  order: 40,
  run: requestMessagePromptDraft,
});
