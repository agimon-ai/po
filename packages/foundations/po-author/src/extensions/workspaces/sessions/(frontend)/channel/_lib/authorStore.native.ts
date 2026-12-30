import { defineSessionStore, type SessionChannelContribution } from '@agimon-ai/po-core/native';

import { authorChannelType, type AuthorHubMessage, type AuthorWebView } from '../../../../../../types/webAuthor';
import { applyAuthorHubMessage, authorBridgeView, dropAuthorViewportSession } from '../../_lib/authorBrowserBridge';
import { parseAuthorHubMessage } from './authorHubMessage';

/**
 * The native copy of authorStore.ts. The phone keeps no grid or workspace
 * annotations, so a dropped session only releases its canvases.
 */
export const author = defineSessionStore<AuthorWebView>({ activation: 'inactive', capabilityCount: 0 });

export const authorChannel: SessionChannelContribution<AuthorHubMessage | AuthorWebView> = {
  channel: authorChannelType,
  parse: parseAuthorHubMessage,
  apply(sessionId, message) {
    if ('activation' in message) {
      author.update(sessionId, () => message);
      return;
    }
    applyAuthorHubMessage(sessionId, message);
    author.update(sessionId, () => authorBridgeView(sessionId));
  },
  drop(sessionId) {
    dropAuthorViewportSession(sessionId);
    author.drop(sessionId);
  },
};
