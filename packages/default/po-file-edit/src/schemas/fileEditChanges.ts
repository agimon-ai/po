import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { PO_FILE_EDIT_CHANGES_SERVICE } from '../constants/package';
import type { PoFileEditChanges } from '../types/editTracker';

/** The session's file-change feed: subscribe to edited paths and flush pending tracking. */
export const PO_FILE_EDIT_CHANGES_CONTRACT = defineServiceContract<PoFileEditChanges>()(PO_FILE_EDIT_CHANGES_SERVICE, {
  scope: 'session',
  description: 'Session file-edit changes: subscribe to paths the agent edited and flush pending edit tracking.',
});
