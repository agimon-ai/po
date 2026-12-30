import { describe, expect, it } from 'vitest';

import { DiReadyLeaseError, DiReloadingError } from '../../src/exports/lifecycle';
import { DiRealmMismatchError } from '../../src/exports/transaction';

describe('@agimon-ai/po-di error identity', () => {
  it('preserves DiReadyLeaseError identity, fields, and derived message', () => {
    const withDetail = new DiReadyLeaseError({ reason: 'disposed', detail: 'Lease closed' });
    expect(withDetail).toBeInstanceOf(Error);
    expect(withDetail).toBeInstanceOf(DiReadyLeaseError);
    expect(withDetail._tag).toBe('DiReadyLeaseError');
    expect(withDetail.name).toBe('DiReadyLeaseError');
    expect(withDetail.code).toBe('ready_lease_rejected');
    expect(withDetail.status).toBe(503);
    expect(withDetail.reason).toBe('disposed');
    expect(withDetail.detail).toBe('Lease closed');
    expect(withDetail.message).toBe('Lease closed');

    const fallback = new DiReadyLeaseError({ reason: 'aborted' });
    expect(fallback.message).toBe('Execution lease rejected: aborted');
    expect(fallback.detail).toBeUndefined();
  });

  it('preserves DiReloadingError identity, fields, and message', () => {
    const err = new DiReloadingError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(DiReloadingError);
    expect(err._tag).toBe('DiReloadingError');
    expect(err.name).toBe('DiReloadingError');
    expect(err.code).toBe('reloading');
    expect(err.status).toBe(503);
    expect(err.message).toBe('Generation is not accepting requests');
  });

  it('preserves DiRealmMismatchError identity, packageName, code, and message', () => {
    const err = new DiRealmMismatchError({ packageName: '@agimon-ai/po-example' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(DiRealmMismatchError);
    expect(err._tag).toBe('DiRealmMismatchError');
    expect(err.name).toBe('DiRealmMismatchError');
    expect(err.code).toBe('di_realm_mismatch');
    expect(err.packageName).toBe('@agimon-ai/po-example');
    expect(err.message).toBe('@agimon-ai/po-example: incompatible DI runtime or cell owner; restart-required');
  });
});
