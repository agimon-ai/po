import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { WebRunToolMessage } from './_components/WebRunToolMessage';
import { webRunActivity } from './_lib/webRunToolView';

export default defineToolRenderer({ message: WebRunToolMessage, activity: (props) => webRunActivity(props, t) });
