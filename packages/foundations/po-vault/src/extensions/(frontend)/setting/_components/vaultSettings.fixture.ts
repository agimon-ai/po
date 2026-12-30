import type { VaultSecretDraft, VaultSettingsEntry } from '../../../../types/vaultSettings';

/** Design-only values. These fixtures never read or write the vault. */
const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 10, 5, 9, 0);

export const fixtureEntries: VaultSettingsEntry[] = [
  { namespace: 'agiflow', key: 'global', revision: 3, updatedAt: now - 2 * day, shared: false },
  { namespace: 'openai-codex', key: 'default', revision: 12, updatedAt: now - 3 * day, shared: false },
  { namespace: 'mcp.github', key: 'oauth', revision: 1, updatedAt: now - 9 * day, shared: false },
  { namespace: 'mcp.linear', key: 'oauth', revision: 4, updatedAt: now - 14 * day, shared: false },
  { namespace: 'po-browse', key: 'profile/github', revision: 2, updatedAt: now - 21 * day, shared: false },
  { namespace: 'po-image-gen', key: 'api-key', revision: 1, updatedAt: now - 40 * day, shared: false },
];

/** A signed-in computer: some secrets stay here, some are shared with the account. */
export const fixtureSignedInEntries: VaultSettingsEntry[] = [
  ...fixtureEntries.slice(0, 3),
  { namespace: 'mcp.linear', key: 'oauth', revision: 4, updatedAt: now - 14 * day, shared: true },
  { namespace: 'openai', key: 'api-key', revision: 2, updatedAt: now - 6 * day, shared: true },
];

/** Po Cloud: every secret lives in the account. */
export const fixtureCloudEntries: VaultSettingsEntry[] = fixtureSignedInEntries.map((entry) => ({
  ...entry,
  shared: true,
}));

export const emptyDraft: VaultSecretDraft = { namespace: '', key: '', value: '' };

export const filledDraft: VaultSecretDraft = { namespace: 'agiflow', key: 'staging', value: '{ "apiKey": "••••" }' };

export const fixtureErrors = {
  unavailable: 'Saved secrets cannot be listed until the vault opens.',
  namespace: 'Use lowercase letters, numbers, dots and dashes, starting with a letter.',
  conflict: 'This secret changed since you opened it. Close and try again to replace the newest version.',
};

export const mockupNotice = 'Interactive mockup. No secret is read, saved or removed.';
