import type { SavedSecret, SecretDraft } from '../../../../../../types/vaultSecrets';

/** Deterministic story data. Names only: a picker never holds a value. */
export const fixtureSecrets: readonly SavedSecret[] = [
  { name: 'GITHUB_LOGIN', shared: true },
  { name: 'LINEAR_PASSWORD', shared: false },
  { name: 'STAGING_ADMIN', shared: false },
];

export const fixtureDraft: SecretDraft = {
  name: 'GITHUB_LOGIN',
  value: 'correct-horse',
  sites: 'github.com',
  iosApps: '',
  macApps: '',
};
