import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { ExecToolCard } from './_components/ExecToolCard.native';
import { execActivity } from './_lib/execToolView';

export default defineToolRenderer({ message: ExecToolCard, activity: execActivity });
