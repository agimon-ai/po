import { defineFill } from '@agimon-ai/po-core/native';

import { helpGuides } from './_lib/helpGuides';

export default defineFill({
  slot: 'help.guides',
  id: 'Codemode',
  order: 110,
  data: helpGuides,
});
