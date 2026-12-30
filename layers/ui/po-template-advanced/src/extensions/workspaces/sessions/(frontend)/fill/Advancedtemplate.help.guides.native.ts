import { defineFill } from '@agimon-ai/po-core/native';

import { helpGuides } from './_lib/helpGuides';

export default defineFill({
  slot: 'help.guides',
  id: 'Advancedtemplate',
  order: 390,
  data: helpGuides,
});
