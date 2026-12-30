import { defineSettingsPanel } from '@agimon-ai/po-core/native';
import { IdCardIcon } from '@agimon-ai/po-native-components';

import { MyProfileSettings } from '../_components/MyProfileSettings.native';

type PanelIcon = Parameters<typeof defineSettingsPanel>[0]['icon'];

export default defineSettingsPanel({
  label: 'My profile',
  detail: 'Your profile, visible to agents.',
  order: 150,
  // The contract types web marks; the native host draws this one with its own size and colour.
  icon: IdCardIcon as unknown as PanelIcon,
  menuGroup: 'global',
  component: MyProfileSettings,
});
