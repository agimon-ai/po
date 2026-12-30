import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startIosRuntime } from '../_lib/iosActivityStore';
export default defineWebLifecycle(startIosRuntime);
