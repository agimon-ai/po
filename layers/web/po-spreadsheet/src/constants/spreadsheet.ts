/** Window event an agent tool fires after it changes a workbook, so an open canvas reloads. Detail: `{ sessionId, path }`. */
export const SPREADSHEET_CHANGED_EVENT = 'po-spreadsheet:changed';

/** The canvas type id, shared by the server registration and the browser fill. */
export const SPREADSHEET_CANVAS_TYPE = 'spreadsheet';

/** Lowercase path suffix both sides match. CSV stays with Author's built-in view. */
export const SPREADSHEET_SUFFIX = '.xlsx';
