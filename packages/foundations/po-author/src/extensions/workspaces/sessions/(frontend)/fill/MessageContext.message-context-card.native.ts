import { defineFill, type MessageContextCardContribution } from '@agimon-ai/po-core/native';

import { authorNativeOpenSourceAction } from '../_components/AuthorDocumentPanel.native';
import { AuthorMessageContextCard } from '../_components/AuthorMessageContextCard.native';
import { authorMessageContextPath, claimsAuthorMessageContext } from '../_lib/authorMessageContext';

const contribution: MessageContextCardContribution = {
  claims: (context) => claimsAuthorMessageContext(context.body),
  component: AuthorMessageContextCard,
  open(context, props) {
    const path = authorMessageContextPath(context.body);
    if (path === undefined) return;
    try {
      props.openTransientTab(authorNativeOpenSourceAction.createTab({ sessionId: context.sessionId, path }));
    } catch (error) {
      // Not markable here: fall back to the host's own file viewer, and surface the failure when there is none.
      const fallback = props.fileTabFor(path, context.sessionId);
      if (fallback === undefined) throw error;
      props.openTransientTab(fallback);
    }
  },
};

export default defineFill({
  slot: 'message-context-card',
  id: 'author',
  data: contribution,
});
