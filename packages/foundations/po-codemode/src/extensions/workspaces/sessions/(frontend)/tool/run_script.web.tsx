import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { ExecToolCard, execToolOutputs } from './_components/ExecToolCard';
import { execActivity } from './_lib/execToolView';

// run_script reruns a saved exec file, so it shares exec's card, outputs and activity.
export default defineToolRenderer({ message: ExecToolCard, outputs: execToolOutputs, activity: execActivity });
