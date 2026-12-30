import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { taskActivity } from './_lib/taskToolFormat';
import { TaskToolMessage } from './_lib/TaskToolMessage.native';

export default defineToolRenderer({ message: TaskToolMessage, activity: (props) => taskActivity(props, t) });
