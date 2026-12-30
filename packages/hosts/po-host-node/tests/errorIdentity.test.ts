import { describe, expect, it } from 'vitest';

import { BrokerLockLostError, WorkspaceCacheError } from '../src/exports';

describe('@agimon-ai/po-host-node error identity', () => {
  it('preserves BrokerLockLostError identity, status, and JSON serialization', () => {
    const err = new BrokerLockLostError({ message: 'Broker lock ownership was lost or superseded.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BrokerLockLostError);
    expect(err._tag).toBe('BrokerLockLostError');
    expect(err.name).toBe('BrokerLockLostError');
    expect(err.status).toBe(409);
    expect(err.message).toBe('Broker lock ownership was lost or superseded.');

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'BrokerLockLostError',
      message: 'Broker lock ownership was lost or superseded.',
      status: 409,
    });
  });

  it('preserves WorkspaceCacheError identity, code, cause, and JSON serialization', () => {
    const cause = new Error('disk full');
    const err = new WorkspaceCacheError({
      code: 'storage_unavailable',
      message: 'Workspace cache handle has been withdrawn.',
      cause,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(WorkspaceCacheError);
    expect(err._tag).toBe('WorkspaceCacheError');
    expect(err.name).toBe('WorkspaceCacheError');
    expect(err.code).toBe('storage_unavailable');
    expect(err.message).toBe('Workspace cache handle has been withdrawn.');
    expect(err.cause).toBe(cause);

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'WorkspaceCacheError',
      code: 'storage_unavailable',
      message: 'Workspace cache handle has been withdrawn.',
    });
  });
});
