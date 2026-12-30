import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startSettingsRuntime } from '../setting/_lib/settingsRuntime.native';

export default defineWebLifecycle(startSettingsRuntime);
