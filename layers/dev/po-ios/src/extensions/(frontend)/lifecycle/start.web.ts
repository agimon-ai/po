import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startSettingsRuntime } from '../setting/_lib/settingsRuntime';

export default defineWebLifecycle(startSettingsRuntime);
