/** Unambiguous JSON tuple key for a profile integration binding, or `null` when unintegrated. */
export function profileBindingKey(integration: unknown): string | null {
  if (integration === null || integration === undefined || typeof integration !== 'object') return null;
  const candidate = integration as Record<string, unknown>;
  const provider = candidate.provider;
  const organizationId = candidate.organizationId;
  const mailboxId = candidate.mailboxId;
  const credentialRef = candidate.credentialRef;
  if (
    typeof provider !== 'string' ||
    provider === '' ||
    typeof organizationId !== 'string' ||
    organizationId === '' ||
    typeof mailboxId !== 'string' ||
    mailboxId === '' ||
    typeof credentialRef !== 'string' ||
    credentialRef === ''
  ) {
    return null;
  }
  return JSON.stringify([provider, organizationId, mailboxId, credentialRef]);
}

/** Edge-safe 64-char lowercase hex SHA-256 digest of a personal catalog declaring file path, never storing raw paths. */
export async function profileCatalogDigest(declaringFile: string): Promise<string> {
  const bytes = new TextEncoder().encode(declaringFile);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
