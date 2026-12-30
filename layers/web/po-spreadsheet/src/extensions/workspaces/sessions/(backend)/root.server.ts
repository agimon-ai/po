import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_WORKER_THREADS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';

import { createSpreadsheetSessionRoot } from './_lib/spreadsheetSessionRoot';

export default defineRoot(createSpreadsheetSessionRoot, {
  id: '@agimon-ai/po-spreadsheet/session',
  exclusive: false,
  inject: [PO_FS_CONTRACT, PO_WORKER_THREADS_CONTRACT],
});
