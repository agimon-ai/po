import { parseProfileVaultSecrets } from '@agimon-ai/po-config/profiles';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { CloudCredentialReference, CloudCredentials } from '../../types/cloudCredentials';

/** The hosted session binds this authority. Computers retain the existing Vault integration. */
export const CLOUD_CREDENTIALS_CONTRACT = defineServiceContract<CloudCredentials>()('po/cloud-profile-credentials', {
  scope: 'host',
  description:
    'Delivers a scoped profile credential to a trusted browser origin after current operation authorization.',
});

export function parseCloudCredentialReferences(value: unknown, scope: 'org' | 'member'): CloudCredentialReference[] {
  const invalid = () => new Error('Invalid credential references.');
  if (!Array.isArray(value) || value.length > 32) throw invalid();
  const aliases = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid();
    const ref = entry as CloudCredentialReference;
    if (
      Object.keys(ref).some(
        (key) =>
          ![
            'alias',
            'owner',
            'namespace',
            'key',
            'revision',
            'updatedAt',
            'version',
            'purpose',
            'allowedOrigins',
          ].includes(key),
      ) ||
      !['org', 'member'].includes(ref.owner) ||
      (scope === 'org' && ref.owner !== 'org') ||
      typeof ref.alias !== 'string' ||
      aliases.has(ref.alias) ||
      !Number.isSafeInteger(ref.revision) ||
      ref.revision < 1 ||
      !Number.isSafeInteger(ref.updatedAt) ||
      ref.updatedAt < 1 ||
      typeof ref.version !== 'string' ||
      !/^[a-f0-9]{64}$/.test(ref.version) ||
      typeof ref.purpose !== 'string' ||
      !ref.purpose.trim() ||
      ref.purpose.length > 256
    )
      throw invalid();
    const parsed = parseProfileVaultSecrets({
      [ref.alias]: {
        vault: { namespace: ref.namespace, key: ref.key },
        purposes: ['browser'],
        allowedOrigins: ref.allowedOrigins,
      },
    });
    aliases.add(ref.alias);
    return {
      alias: ref.alias,
      owner: ref.owner,
      namespace: ref.namespace,
      key: ref.key,
      revision: ref.revision,
      updatedAt: ref.updatedAt,
      version: ref.version,
      purpose: ref.purpose.trim(),
      allowedOrigins: [...parsed[ref.alias]!.allowedOrigins],
    };
  });
}
