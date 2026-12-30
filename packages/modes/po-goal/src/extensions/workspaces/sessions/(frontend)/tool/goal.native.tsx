import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { GoalToolMessage } from './_components/GoalToolMessage.native';
import { GOAL_TOOL_NAMES } from './_lib/goalToolRender';

export default defineToolRenderer({ tools: [...GOAL_TOOL_NAMES], message: GoalToolMessage });
