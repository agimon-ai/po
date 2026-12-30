import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startFeedbackRuntime } from '../../workspaces/sessions/(frontend)/_lib/feedbackActivityStore.native';
export default defineWebLifecycle(startFeedbackRuntime);
