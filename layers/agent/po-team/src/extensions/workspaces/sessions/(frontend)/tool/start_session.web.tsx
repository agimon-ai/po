import { defineToolRenderer, t } from '@agimon-ai/po-core/web';

import { StartSessionToolMessage } from './_components/StartSessionToolMessage';
import { startSessionActivity } from './_lib/toolText';

/** The start_session tool's timeline card. The filename names the tool it renders. */
export default defineToolRenderer({
  message: StartSessionToolMessage,
  activity: (props) => startSessionActivity(props, t),
});
