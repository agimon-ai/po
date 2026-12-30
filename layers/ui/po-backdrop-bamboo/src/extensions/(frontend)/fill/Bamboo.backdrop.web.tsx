import { defineFill } from '@agimon-ai/po-core/web';

import { BambooInk } from './_components/BambooInk';

/** Po's default background: Po in the outback gum bush, painted in watercolour and ink, behind whichever template is in use. `data` names it in Settings. */
export default defineFill({
  data: { label: 'Po eucalyptus', description: 'Po in the outback gum bush, painted in watercolour and ink.' },
  component: () => <BambooInk />,
});
