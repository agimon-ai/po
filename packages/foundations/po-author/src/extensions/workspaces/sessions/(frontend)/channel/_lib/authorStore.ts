import { defineSessionStore, type SessionChannelContribution } from '@agimon-ai/po-core/web';

import { authorChannelType, type AuthorHubMessage, type AuthorWebView } from '../../../../../../types/webAuthor';
import { applyAuthorHubMessage, authorBridgeView, dropAuthorViewportSession } from '../../_lib/authorBrowserBridge';
import { clearAuthorGridGeometry } from '../../_lib/authorGrid';
import { dropAuthorSession } from '../../_lib/authorWorkspaceStore';
import { parseAuthorHubMessage } from './authorHubMessage';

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
    clearAuthorGridGeometry(sessionId);
    dropAuthorViewportSession(sessionId);
    dropAuthorSession(sessionId);
    author.drop(sessionId);
  },
};
