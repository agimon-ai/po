import { defineFill } from '@agimon-ai/po-core/native';

import { authorNativeOpenSourceAction } from '../_components/AuthorDocumentPanel.native';

export default defineFill({
  slot: 'author.open-source',
  id: 'author',
  data: authorNativeOpenSourceAction,
});
