import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { ExecToolCard, execToolOutputs } from './_components/ExecToolCard';
import { execActivity } from './_lib/execToolView';

export default defineToolRenderer({ message: ExecToolCard, outputs: execToolOutputs, activity: execActivity });
