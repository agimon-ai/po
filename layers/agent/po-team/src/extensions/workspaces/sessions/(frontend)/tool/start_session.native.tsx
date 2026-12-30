import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { StartSessionToolMessage } from './_components/StartSessionToolMessage.native';
import { startSessionActivity } from './_lib/toolText';

export default defineToolRenderer({
  message: StartSessionToolMessage,
  activity: (props) => startSessionActivity(props, t),
});
