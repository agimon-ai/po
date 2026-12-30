import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startEnvironmentRuntime } from '../../workspaces/sessions/(frontend)/_lib/environmentSessionStore';

export default defineWebLifecycle(startEnvironmentRuntime);
