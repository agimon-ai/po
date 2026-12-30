import { prepareSealedChannel } from '@agimon-ai/po-web-security/browser';

import { createPortableLink } from './portable';
import type { RosterPeerLinkPorts } from './type';

export function createRosterPeerLink(ports: RosterPeerLinkPorts) {
  return createPortableLink(ports, prepareSealedChannel);
}
