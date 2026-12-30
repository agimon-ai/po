import { describe, expect, it } from 'vitest';

import { PersonProfileConflictError } from '../../src/dataTypes/personProfileErrors';
import { ProfileCreationError } from '../../src/dataTypes/profileCreationErrors';
import { EditRefused } from '../../src/dataTypes/profileManagementErrors';
import { ProfileResolutionInterrupted } from '../../src/dataTypes/profileResolutionErrors';
import { ProfileScriptRefusal } from '../../src/dataTypes/profileScriptStoreErrors';
import { ProfileAdminError, ProfileProviderCheckError, ProfileRestoreError } from '../../src/exports/index';

describe('po-profile errors', () => {
  it('preserves exported error identity, fields, and instanceof', () => {
    const admin = new ProfileAdminError({ status: 403, message: 'Forbidden' });
    expect(admin).toBeInstanceOf(Error);
    expect(admin).toBeInstanceOf(ProfileAdminError);
    expect(admin._tag).toBe('ProfileAdminError');
    expect(admin.name).toBe('ProfileAdminError');
    expect(admin.status).toBe(403);
    expect(admin.message).toBe('Forbidden');

    const restore = new ProfileRestoreError({ code: 'timeout' });
    expect(restore).toBeInstanceOf(Error);
    expect(restore).toBeInstanceOf(ProfileRestoreError);
    expect(restore._tag).toBe('ProfileRestoreError');
    expect(restore.name).toBe('ProfileRestoreError');
    expect(restore.code).toBe('timeout');
    expect(restore.lifecycleReason).toBe('profile_timeout');
    expect(restore.retryable).toBe(true);
    expect(restore.message).toBe('The saved profile could not be restored (timeout).');

    const provider = new ProfileProviderCheckError({
      provider: 'github',
      code: 'auth_expired',
      reason: 'Token expired',
      transient: true,
    });
    expect(provider).toBeInstanceOf(Error);
    expect(provider).toBeInstanceOf(ProfileProviderCheckError);
    expect(provider._tag).toBe('ProfileProviderCheckError');
    expect(provider.name).toBe('ProfileProviderCheckError');
    expect(provider.transient).toBe(true);
    expect(provider.message).toContain('github');
  });

  it('preserves internal profile error identity and defaults', () => {
    const conflict = new PersonProfileConflictError({});
    expect(conflict).toBeInstanceOf(PersonProfileConflictError);
    expect(conflict._tag).toBe('PersonProfileConflictError');
    expect(conflict.status).toBe(409);
    expect(conflict.message).toBe('Person changed since it was read');

    const creation = new ProfileCreationError({ status: 422, message: 'Invalid' });
    expect(creation._tag).toBe('ProfileCreationError');
    expect(creation.status).toBe(422);

    const refused = new EditRefused({ status: 403 });
    expect(refused._tag).toBe('EditRefused');
    expect(refused.message).toBe('Profile section is read-only');

    const interrupted = new ProfileResolutionInterrupted({ message: 'Interrupted' });
    expect(interrupted._tag).toBe('ProfileResolutionInterrupted');

    const script = new ProfileScriptRefusal({ kind: 'invalid', message: 'Bad script' });
    expect(script._tag).toBe('ProfileScriptRefusal');
    expect(script.kind).toBe('invalid');
  });
});
