import { defineSettingsSection, t } from '@agimon-ai/po-core/web';
import { MicIcon } from '@agimon-ai/po-web-components';

import { createVoiceSettingsSection } from '../_lib/voiceSettings';

export default defineSettingsSection(createVoiceSettingsSection(t, MicIcon));
