import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { SubagentToolMessage } from './_components/SubagentToolMessage';
import { subagentActivity } from './_lib/toolText';

/** The subagent tool's timeline card. The filename names the tool it renders. */
export default defineToolRenderer({ message: SubagentToolMessage, activity: (props) => subagentActivity(props, t) });
