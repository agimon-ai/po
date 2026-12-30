import { qualifyHostId, splitHostId } from './hostIdentity';

export function isVaultEnvironmentId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

/** Old page ids that now name another page: the environment page became Vault, and Presets became Extensions. */
const RENAMED_SETTINGS_SECTIONS: Readonly<Record<string, string>> = { environment: 'vault', presets: 'extensions' };

export function canonicalSettingsSection(section: string): string {
  const owner = splitHostId(section);
  const localId = owner?.localId ?? section;
  const renamed = Object.hasOwn(RENAMED_SETTINGS_SECTIONS, localId) ? RENAMED_SETTINGS_SECTIONS[localId] : undefined;
  if (renamed === undefined) return section;
  return owner ? qualifyHostId(owner.hostId, renamed) : renamed;
}
