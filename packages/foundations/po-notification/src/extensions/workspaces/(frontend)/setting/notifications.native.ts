import { defineSettingsSection, t } from '@agimon-ai/po-core/native';

import { createNotificationSettingsSection } from '../../../(frontend)/_lib/notificationSettings';

export default defineSettingsSection(createNotificationSettingsSection(t));
