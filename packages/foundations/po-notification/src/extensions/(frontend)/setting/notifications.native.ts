import { defineSettingsSection, t } from '@agimon-ai/po-core/native';

import { createNotificationSettingsSection } from '../_lib/notificationSettings';

export default defineSettingsSection(createNotificationSettingsSection(t));
