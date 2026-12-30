import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startSendToSessionRuntime } from '../_lib/sendToSessionRequest.native';

export default defineWebLifecycle(startSendToSessionRuntime);
