import { defineFill, t } from '@agimon-ai/po-core/native';

import { PromptsInsertPanel } from './_components/PromptsInsertPanel.native';

/** The phone's Insert sheet draws `data` as the row and `component` as the page it opens. */
export default defineFill({
  data: {
    get title() {
      return t('prompts.ui.prompts', 'Prompts');
    },
    get hint() {
      return t('prompts.ui.insertSavedHint', 'Add one of your saved prompts');
    },
    glyph: 'P',
  },
  component: PromptsInsertPanel,
});
