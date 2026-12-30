import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { WebRunToolMessage } from './_components/WebRunToolMessage.native';
import { webRunActivity } from './_lib/webRunToolView';

export default defineToolRenderer({ message: WebRunToolMessage, activity: (props) => webRunActivity(props, t) });
