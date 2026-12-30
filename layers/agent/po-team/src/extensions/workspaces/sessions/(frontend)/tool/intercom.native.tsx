import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { IntercomToolMessage } from './_components/IntercomToolMessage.native';
import { intercomActivity } from './_lib/toolText';

/** The intercom tool's timeline card on the phone. The filename names the tool it renders. */
export default defineToolRenderer({ message: IntercomToolMessage, activity: (props) => intercomActivity(props, t) });
