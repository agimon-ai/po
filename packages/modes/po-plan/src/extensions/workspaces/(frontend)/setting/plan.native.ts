import { defineSettingsSection, t } from '@agimon-ai/po-core/native';

import { createPlanSettingsSection } from '../../../(frontend)/_lib/planSettings';

export default defineSettingsSection(createPlanSettingsSection(t));
