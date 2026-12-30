import { defineSettingsSection, t } from '@agimon-ai/po-core/native';

import { createAutocompactSettingsSection } from '../_lib/autocompactSettings';

export default defineSettingsSection(createAutocompactSettingsSection(t));
