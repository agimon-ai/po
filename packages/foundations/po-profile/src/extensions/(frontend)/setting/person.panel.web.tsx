import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { IdCardIcon } from '@agimon-ai/po-web-components';

import { MyProfileSettings } from '../_components/MyProfileSettings';

export default defineSettingsPanel({
  label: 'My profile',
  detail: 'Your profile, visible to agents.',
  order: 150,
  icon: IdCardIcon,
  menuGroup: 'global',
  component: MyProfileSettings,
});
