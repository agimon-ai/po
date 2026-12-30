import { defineFill } from '@agimon-ai/po-core/native';
import { DeviceEventEmitter } from 'react-native';

import { api } from '../../../../../../generated/client.native';
import {
  SPREADSHEET_CANVAS_TYPE,
  SPREADSHEET_CHANGED_EVENT,
  SPREADSHEET_SUFFIX,
} from '../../../../../constants/spreadsheet';
import type { AuthorCanvasTypeContribution } from '../../../../../types/authorCanvas';
import { SpreadsheetCanvasPanelNative } from './_components/SpreadsheetCanvasPanel.native';
import { createSpreadsheetTools } from './_lib/spreadsheetTools';

/** Fills slot `author.canvas-type` on the phone: the same workbook canvas and agent tools as the web. */
export default defineFill({
  data: {
    version: 1,
    type: SPREADSHEET_CANVAS_TYPE,
    match: (path: string) => path.toLowerCase().endsWith(SPREADSHEET_SUFFIX),
    tools: createSpreadsheetTools({
      client: (sessionId) => api.session(sessionId),
      changed: (detail) => DeviceEventEmitter.emit(SPREADSHEET_CHANGED_EVENT, detail),
    }),
    panel: SpreadsheetCanvasPanelNative,
  } satisfies AuthorCanvasTypeContribution,
});
