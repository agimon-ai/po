import { defineFill } from '@agimon-ai/po-core/web';

import { api } from '../../../../../../generated/client';
import {
  SPREADSHEET_CANVAS_TYPE,
  SPREADSHEET_CHANGED_EVENT,
  SPREADSHEET_SUFFIX,
} from '../../../../../constants/spreadsheet';
import type { AuthorCanvasTypeContribution } from '../../../../../types/authorCanvas';
import { SpreadsheetCanvasPanel } from './_components/SpreadsheetCanvasPanel';
import { createSpreadsheetTools } from './_lib/spreadsheetTools';

/** Fills slot `author.canvas-type`: `.xlsx` canvases open as a GridCraft workbook with its own agent tools. */
export default defineFill({
  data: {
    version: 1,
    type: SPREADSHEET_CANVAS_TYPE,
    match: (path: string) => path.toLowerCase().endsWith(SPREADSHEET_SUFFIX),
    tools: createSpreadsheetTools({
      client: (sessionId) => api.session(sessionId),
      changed: (detail) => window.dispatchEvent(new CustomEvent(SPREADSHEET_CHANGED_EVENT, { detail })),
    }),
    panel: SpreadsheetCanvasPanel,
  } satisfies AuthorCanvasTypeContribution,
});
