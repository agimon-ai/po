import { expect, it } from 'vitest';

import { SpaceApiError, SpaceDenied } from '../../src/dataTypes/spaceApiErrors';
import { disambiguateHostLabels } from '../../src/extensions/(frontend)/_lib/hostLabel';
import { isReadOnlyError, safeListing, spaceFailure } from '../../src/extensions/(frontend)/_lib/spaceDenied';

it('marks a refusal so a poller stops asking, and leaves other failures retryable', () => {
  const refused = spaceFailure({ status: 403 }, 'fallback');
  expect(refused).toBeInstanceOf(SpaceDenied);
  expect(refused.message).toBe('fallback');
  // A team host answers 401 to a device it cannot name. Polling does not sign anyone in.
  expect(spaceFailure({ status: 401 }, 'fallback')).toBeInstanceOf(SpaceDenied);
  for (const status of [0, 404, 409, 413, 500, 503]) {
    const failed = spaceFailure({ status }, 'Files could not be loaded.');
    expect(failed).not.toBeInstanceOf(SpaceDenied);
    expect(failed.message).toBe('Files could not be loaded.');
  }
});

it('never passes the server words of a listing on, since they can name local paths', () => {
  const listed = safeListing({ items: [], error: '/Users/x/secret: EACCES' }, "Couldn't load files.");
  expect(listed.error).toBe("Couldn't load files.");
  expect(JSON.stringify(listed)).not.toContain('/Users/x');
  const fine = { items: [] };
  expect(safeListing(fine, 'fallback')).toBe(fine);
});

it('preserves 403 read-only separately from SpaceDenied', () => {
  const roFromData = spaceFailure({ status: 403, data: { code: 'read-only' } }, 'Read only');
  expect(roFromData).toBeInstanceOf(SpaceApiError);
  expect(roFromData).not.toBeInstanceOf(SpaceDenied);
  expect(isReadOnlyError(roFromData)).toBe(true);

  const roFromCode = spaceFailure({ status: 403, code: 'read_only' }, 'Read only');
  expect(roFromCode).not.toBeInstanceOf(SpaceDenied);
  expect(isReadOnlyError(roFromCode)).toBe(true);

  const denied = spaceFailure({ status: 403, data: { code: 'forbidden' } }, 'Denied');
  expect(denied).toBeInstanceOf(SpaceDenied);
  expect(isReadOnlyError(denied)).toBe(false);
});

it('disambiguates twin-named hosts with shortest unique prefix starting at 6 chars', () => {
  const labels = disambiguateHostLabels([
    { hostId: 'mac', label: 'MacBook Pro' },
    { hostId: 'mac-b', label: 'MacBook Pro' },
    { hostId: '111111aaaa', label: 'Studio' },
    { hostId: '111111bbbb', label: 'Studio' },
    { hostId: 'unique-1', label: 'Desktop' },
  ]);
  expect(labels.get('mac')).toBe('MacBook Pro (mac)');
  expect(labels.get('mac-b')).toBe('MacBook Pro (mac-b)');
  expect(labels.get('111111aaaa')).toBe('Studio (111111a)');
  expect(labels.get('111111bbbb')).toBe('Studio (111111b)');
  expect(labels.get('unique-1')).toBe('Desktop');

  const withFallback = disambiguateHostLabels([
    { hostId: 'same', label: 'Twin' },
    { hostId: 'same', label: 'Twin' },
    { hostId: 'blank-1', label: '' },
  ]);
  expect(withFallback.get('same')).toBe('Twin');
  expect(withFallback.get('blank-1')).toBe('');
});
