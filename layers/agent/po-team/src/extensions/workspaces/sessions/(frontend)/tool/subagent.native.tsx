import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { SubagentToolMessage } from './_components/SubagentToolMessage.native';
import { subagentActivity } from './_lib/toolText';

/** The subagent tool's timeline card on the phone. The filename names the tool it renders. */
export default defineToolRenderer({ message: SubagentToolMessage, activity: (props) => subagentActivity(props, t) });
