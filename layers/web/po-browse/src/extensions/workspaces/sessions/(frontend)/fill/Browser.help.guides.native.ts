import { defineFill } from '@agimon-ai/po-core/native';

import { helpGuides } from './_lib/helpGuides';

export default defineFill({
  slot: 'help.guides',
  id: 'Browser',
  order: 420,
  data: helpGuides,
});
