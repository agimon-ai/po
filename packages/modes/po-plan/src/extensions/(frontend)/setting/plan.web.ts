import { defineSettingsSection, t } from '@agimon-ai/po-core/web';
import { TaskIcon } from '@agimon-ai/po-web-components';

import { createPlanSettingsSection } from '../_lib/planSettings';

export default defineSettingsSection(createPlanSettingsSection(t, TaskIcon));
