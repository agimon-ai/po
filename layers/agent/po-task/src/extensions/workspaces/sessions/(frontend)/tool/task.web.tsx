import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { taskActivity } from './_lib/taskToolFormat';
import { TaskToolMessage } from './_lib/TaskToolMessage';

export default defineToolRenderer({ message: TaskToolMessage, activity: (props) => taskActivity(props, t) });
