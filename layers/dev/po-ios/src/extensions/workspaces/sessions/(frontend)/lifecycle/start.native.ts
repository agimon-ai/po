import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startIosRuntime } from '../_lib/iosActivityStore.native';
export default defineWebLifecycle(startIosRuntime);
