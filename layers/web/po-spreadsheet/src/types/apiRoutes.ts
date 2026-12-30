import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { SpreadsheetDownload, SpreadsheetView } from './spreadsheetApi';

export const routes = {
  view: {
    method: 'GET',
    path: '/workbook',
    query: ['path', 'sheet'],
    response: undefined as unknown as ApiResponseOf<SpreadsheetView>,
  },
  /** Body: `SpreadsheetEditRequest`. Answers with the edited sheet. */
  edit: { method: 'POST', path: '/workbook/edit', response: undefined as unknown as ApiResponseOf<SpreadsheetView> },
  /** Body: `{ path, sheet }`. The person agreed to save a workbook whose file state is `consent`. */
  consent: {
    method: 'POST',
    path: '/workbook/consent',
    response: undefined as unknown as ApiResponseOf<SpreadsheetView>,
  },
  download: {
    method: 'GET',
    path: '/workbook/download',
    query: ['path'],
    response: undefined as unknown as ApiResponseOf<SpreadsheetDownload>,
  },
} as const satisfies ApiRoutes;
