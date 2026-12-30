import { describe, expect, it } from 'vitest';

import { ApprovalRequestError } from '../../src/dataTypes/approvalRootErrors';

describe('ApprovalRequestError', () => {
  it('preserves identity, default status/code derivation, and instanceof', () => {
    const def = new ApprovalRequestError({ message: 'Conflict' });
    expect(def).toBeInstanceOf(Error);
    expect(def).toBeInstanceOf(ApprovalRequestError);
    expect(def._tag).toBe('ApprovalRequestError');
    expect(def.name).toBe('ApprovalRequestError');
    expect(def.status).toBe(409);
    expect(def.code).toBeUndefined();

    const forbidden = new ApprovalRequestError({ message: 'Denied', status: 403 });
    expect(forbidden.code).toBe('forbidden');

    const notFound = new ApprovalRequestError({ message: 'Missing', status: 404 });
    expect(notFound.code).toBe('not_found');

    const explicit = new ApprovalRequestError({ message: 'Gone', status: 404, code: 'gone' });
    expect(explicit.code).toBe('gone');
  });
});
