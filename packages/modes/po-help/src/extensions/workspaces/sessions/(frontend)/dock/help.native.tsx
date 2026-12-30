import { defineDockFace } from '@agimon-ai/po-core/native';

import { HelpGuidesFace } from './_components/HelpGuidesPanel.native';

export default defineDockFace({
  id: 'help',
  label: 'Help',
  translateLabel: (t) => t('help.guides.help', 'Help'),
  order: 50,
  panel: HelpGuidesFace,
  ownsScroll: true,
});
