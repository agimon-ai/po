import { defineDockFace } from '@agimon-ai/po-core/web';
import { EditIcon } from '@agimon-ai/po-web-components';

import {
  authorCanvasTypeForPath,
  authorCanvasTypesFor,
  subscribeAllAuthorCanvasTypes,
} from '../_lib/authorCanvasTypes';
import { authorWorkspace } from '../_lib/authorWorkspaceStore';
import { AuthorPanel } from './_components/AuthorPanel';

export default defineDockFace({
  id: 'authoring',
  label: 'Author',
  translateLabel: (t) => t('author.ui.author', 'Author'),
  icon: EditIcon,
  order: 30,
  panel: AuthorPanel,
  visibility: {
    subscribe(listener: () => void) {
      const subscription = authorWorkspace.store.subscribe(listener);
      const unsubscribeTypes = subscribeAllAuthorCanvasTypes(listener);
      return () => {
        subscription.unsubscribe();
        unsubscribeTypes();
      };
    },
    // A canvas type that takes feedback on itself (`authorDock: false`) hides this tab while it is focused.
    isVisible(sessionId: string | null) {
      if (sessionId === null) return false;
      const path = authorWorkspace.store.state.sessions[sessionId]?.focusedDocument?.path;
      if (path === undefined) return false;
      return authorCanvasTypeForPath(authorCanvasTypesFor(sessionId), path)?.authorDock !== false;
    },
  },
});
