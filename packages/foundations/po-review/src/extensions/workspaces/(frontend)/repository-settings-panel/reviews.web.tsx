import { defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';
import { ShieldIcon } from '@agimon-ai/po-web-components';

import { ReviewsRepositoryPanel } from './_components/ReviewsRepositoryPanel';

export default defineRepositorySettingsPanel({
  label: 'Reviews',
  detail: 'Choose when Po asks for a second opinion.',
  order: 130,
  icon: ShieldIcon,
  component: ReviewsRepositoryPanel,
});
