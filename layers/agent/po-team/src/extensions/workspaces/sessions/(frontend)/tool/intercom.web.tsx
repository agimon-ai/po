import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { IntercomToolMessage } from './_components/IntercomToolMessage';
import { intercomActivity } from './_lib/toolText';

/** The intercom tool's timeline card. The filename names the tool it renders. */
export default defineToolRenderer({ message: IntercomToolMessage, activity: (props) => intercomActivity(props, t) });
