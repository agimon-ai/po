import { defineLeaderBinding, t } from '@agimon-ai/po-core/web';

export default defineLeaderBinding({
  path: [
    {
      key: 'h',
      label: t('help.brain.helpLabel', 'help'),
      detail: t('help.brain.packageDocsAndLogs', 'package docs and logs'),
    },
    {
      key: 'e',
      label: t('help.brain.toggle', 'toggle'),
      detail: t('help.brain.toggleHelp', 'load or hide package Help'),
    },
  ],
  command: 'mode help',
});
