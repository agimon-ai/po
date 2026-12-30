import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { NetworkToolMessage } from './_components/NetworkToolMessage';
import { networkActivity } from './_lib/networkActivity';

/** The network namespace's recorded calls. Named by hand: the dotted tool names are not a filename. */
export default defineToolRenderer({
  tools: ['network.send', 'network.ask', 'network.reply'],
  message: NetworkToolMessage,
  activity: networkActivity,
});
