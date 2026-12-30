import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { presentation } from '../_lib/feedbackActivityStore';
import { AskUserQuestionToolMessage } from './_components/AskUserQuestionToolMessage';
import { QuestionnairePrompt } from './_components/QuestionnairePrompt';
import { askActivity } from './_lib/askUserText';
import { readPromptQuestions } from './_lib/questionnaireDraft';

export default defineToolRenderer({
  inlineRetentionSource: presentation.inlineRetentionSource,
  message: AskUserQuestionToolMessage,
  activity: (props) => askActivity(props, t),
  prompt: {
    claims: (dialog, args) =>
      dialog.method === 'select' &&
      readPromptQuestions(args).some((question) => dialog.title.startsWith(question.question)),
    component: QuestionnairePrompt,
  },
});
