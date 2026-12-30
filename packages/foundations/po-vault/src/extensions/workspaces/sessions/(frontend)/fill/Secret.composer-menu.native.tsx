import { defineFill } from '@agimon-ai/po-core/native';

import { SecretInsertPanel } from './_components/SecretInsertPanel.native';

/** The phone's Insert sheet draws `data` as the row and `component` as the page it opens. */
export default defineFill({
  data: {
    title: 'Secrets',
    hint: 'Attach a saved password or key',
    translateCopy: (t: (key: string, fallback: string) => string) => ({
      title: t('vault.insert.title', 'Secrets'),
      hint: t('vault.insert.hint', 'Attach a saved password or key'),
    }),
  },
  component: SecretInsertPanel,
});
