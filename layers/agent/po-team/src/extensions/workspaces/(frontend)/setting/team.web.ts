import { defineSettingsSection, t } from '@agimon-ai/po-core/web';
import { UsersIcon } from '@agimon-ai/po-web-components';

import { createTeamSettingsSection } from '../../../(frontend)/_lib/teamSettings';

export default defineSettingsSection({ ...createTeamSettingsSection(t), icon: UsersIcon });
