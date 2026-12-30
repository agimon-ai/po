import { expect, it } from 'vitest';

import { mcpFailureKind } from '../../../src/services/mcpFailure';

it('keeps only known diagnostic categories, never MCP credentials or custom names', () => {
  const secret = 'Bearer private-token';
  for (const code of ['EACCES', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED']) {
    expect(mcpFailureKind(Object.assign(new Error(secret), { code }))).toBe(code);
  }
  expect(mcpFailureKind(Object.assign(new Error(secret), { code: secret, name: secret }))).toBe('unclassified error');
  expect(mcpFailureKind(new SyntaxError(secret))).toBe('invalid syntax');
  expect(mcpFailureKind(new DOMException(secret, 'AbortError'))).toBe('cancelled');
  expect(mcpFailureKind(secret)).toBe('non-error rejection');
  expect(
    mcpFailureKind(
      Object.defineProperty({}, 'code', {
        get: () => {
          throw new Error(secret);
        },
      }),
    ),
  ).toBe('unreadable failure');
});
