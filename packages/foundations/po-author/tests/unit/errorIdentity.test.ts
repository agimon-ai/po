import { describe, expect, it } from 'vitest';

import { AuthorBridgeError } from '../../src/dataTypes/AuthorBridgeError';
import { AuthorConflictError } from '../../src/dataTypes/AuthorConflictError';
import { DocumentRequestError } from '../../src/dataTypes/DocumentRequestError';

describe('po-author error identity', () => {
  it('AuthorBridgeError carries tag, name, status, message, and Error prototype', () => {
    const error = new AuthorBridgeError({ message: 'Invalid request.', status: 400 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AuthorBridgeError);
    expect(error._tag).toBe('AuthorBridgeError');
    expect(error.name).toBe('AuthorBridgeError');
    expect(error.status).toBe(400);
    expect(error.message).toBe('Invalid request.');
  });

  it('AuthorConflictError carries tag, name, path, message, and Error prototype', () => {
    const error = new AuthorConflictError({ path: 'docs/plan.md' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AuthorConflictError);
    expect(error._tag).toBe('AuthorConflictError');
    expect(error.name).toBe('AuthorConflictError');
    expect(error.path).toBe('docs/plan.md');
    expect(error.message).toBe('This file changed elsewhere. Keep your edits and reopen it before saving.');
  });

  it('DocumentRequestError carries tag, name, status, message, and Error prototype', () => {
    const error = new DocumentRequestError({ message: 'Not found.', status: 404 });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DocumentRequestError);
    expect(error._tag).toBe('DocumentRequestError');
    expect(error.name).toBe('DocumentRequestError');
    expect(error.status).toBe(404);
    expect(error.message).toBe('Not found.');
  });
});
