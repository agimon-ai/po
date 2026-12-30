import { defineFill } from '@agimon-ai/po-core/web';

import { helpGuides } from './_lib/helpGuides';

export default defineFill({
  slot: 'help.guides',
  id: 'Desktoptemplate',
  order: 400,
  data: helpGuides,
});
