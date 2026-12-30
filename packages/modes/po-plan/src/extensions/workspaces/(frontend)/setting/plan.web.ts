import { defineSettingsSection, t } from '@agimon-ai/po-core/web';
import { TaskIcon } from '@agimon-ai/po-web-components';

import { createPlanSettingsSection } from '../../../(frontend)/_lib/planSettings';

export default defineSettingsSection(createPlanSettingsSection(t, TaskIcon));
