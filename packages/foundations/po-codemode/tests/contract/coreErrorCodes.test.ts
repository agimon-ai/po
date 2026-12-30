import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PO_CODEMODE_CORE_ERROR_CODES } from '../../src/constants/codemodePolicy';

describe('PO_CODEMODE_CORE_ERROR_CODES', () => {
  it('declares every literal po-core dispatch refusal code for member telemetry', () => {
    const source = readFileSync(
      new URL('../../../../core/po-core/src/services/operationDispatch/index.ts', import.meta.url),
      'utf8',
    );
    const codes = [...source.matchAll(/code: '([^']+)'/gu)].map((match) => match[1]);
    expect(codes).toContain('operation/approved-args-changed');
    expect(PO_CODEMODE_CORE_ERROR_CODES).toEqual(expect.arrayContaining(codes));
  });
});
