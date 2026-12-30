import { defineSettingsSection, t } from '@agimon-ai/po-core/native';

import { createVoiceSettingsSection } from '../_lib/voiceSettings';

export default defineSettingsSection(createVoiceSettingsSection(t));
