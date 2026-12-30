import { defineDockFace } from '@agimon-ai/po-core/web';
import { HelpIcon } from '@agimon-ai/po-web-components';

import { HelpGuidesFace } from './_components/HelpGuidesPanel';

export default defineDockFace({
  id: 'help',
  label: 'Help',
  translateLabel: (t) => t('help.guides.help', 'Help'),
  icon: HelpIcon,
  order: 50,
  panel: HelpGuidesFace,
});
