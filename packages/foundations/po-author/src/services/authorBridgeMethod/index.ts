import { defineServerMethod, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';

import { authorBridgeMethod } from '../../schemas/authorFacade';
import { authorChannelType } from '../../types/webAuthor';

export function createAuthorBridgeMethod(scope: 'host' | 'workspace', host: PoServerHostService) {
  return defineServerMethod(authorBridgeMethod(scope), ({ sessionId, message }, caller) => {
    if (!caller.connectionId) throw new Error('Author bridge requires an authenticated browser connection.');
    if (!host.context.receiveChannel?.(sessionId, authorChannelType, message, caller.connectionId))
      throw new Error('Author bridge session is outside this mount.');
    return {};
  });
}
