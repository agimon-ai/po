import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startEnvironmentRuntime } from '../../workspaces/sessions/(frontend)/_lib/environmentSessionStore.native';

export default defineWebLifecycle(startEnvironmentRuntime);
