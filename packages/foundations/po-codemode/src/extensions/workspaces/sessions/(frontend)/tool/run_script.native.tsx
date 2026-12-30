import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { ExecToolCard } from './_components/ExecToolCard.native';
import { execActivity } from './_lib/execToolView';

// run_script reruns a saved exec file, so it shares exec's card and activity.
export default defineToolRenderer({ message: ExecToolCard, activity: execActivity });
