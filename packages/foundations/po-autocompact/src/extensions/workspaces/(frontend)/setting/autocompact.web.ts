import { defineSettingsSection, t } from '@agimon-ai/po-core/web';
import { ShrinkIcon } from '@agimon-ai/po-web-components';

import { createAutocompactSettingsSection } from '../../../(frontend)/_lib/autocompactSettings';

export default defineSettingsSection(createAutocompactSettingsSection(t, ShrinkIcon));
