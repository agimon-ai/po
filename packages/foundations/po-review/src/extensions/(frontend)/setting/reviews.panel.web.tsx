import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { ShieldIcon } from '@agimon-ai/po-web-components';

import { ReviewsSettingsPanel } from './_components/ReviewsSettingsPanel';

export default defineSettingsPanel({
  label: 'Reviews',
  detail: 'Choose when Po asks for a second opinion.',
  order: 150,
  icon: ShieldIcon,
  component: ReviewsSettingsPanel,
});
