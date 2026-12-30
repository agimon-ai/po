import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startSendToSessionRuntime } from '../_lib/sendToSessionRequest';

export default defineWebLifecycle(startSendToSessionRuntime);
