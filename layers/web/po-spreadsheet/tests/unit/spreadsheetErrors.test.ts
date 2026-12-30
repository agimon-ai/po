import { describe, expect, it } from 'vitest';

import { RequestError } from '../../src/dataTypes/spreadsheetApiErrors';
import { SpreadsheetEngineCallError, SpreadsheetEngineStopped } from '../../src/dataTypes/spreadsheetEngineErrors';

describe('po-spreadsheet tagged errors', () => {
  it('preserves RequestError identity, status, and message', () => {
    const error = new RequestError({ message: 'The workbook was not found.', status: 404 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(RequestError);
    expect(error._tag).toBe('RequestError');
    expect(error.name).toBe('RequestError');
    expect(error.status).toBe(404);
    expect(error.message).toBe('The workbook was not found.');
  });

  it('preserves SpreadsheetEngineStopped identity and message', () => {
    const error = new SpreadsheetEngineStopped({ message: 'The workbook is no longer open.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SpreadsheetEngineStopped);
    expect(error._tag).toBe('SpreadsheetEngineStopped');
    expect(error.name).toBe('SpreadsheetEngineStopped');
    expect(error.message).toBe('The workbook is no longer open.');
  });

  it('preserves SpreadsheetEngineCallError identity, message, and cause', () => {
    const cause = new Error('worker closed');
    const error = new SpreadsheetEngineCallError({ message: 'worker closed', cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SpreadsheetEngineCallError);
    expect(error._tag).toBe('SpreadsheetEngineCallError');
    expect(error.name).toBe('SpreadsheetEngineCallError');
    expect(error.message).toBe('worker closed');
    expect(error.cause).toBe(cause);
  });
});
