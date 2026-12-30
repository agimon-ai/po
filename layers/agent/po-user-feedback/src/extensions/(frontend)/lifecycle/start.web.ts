import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startFeedbackRuntime } from '../../workspaces/sessions/(frontend)/_lib/feedbackActivityStore';
export default defineWebLifecycle(startFeedbackRuntime);
