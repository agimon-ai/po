import { parseCloudCredentialReferences, type CloudCredentialReference } from '@agimon-ai/po-profile';

type Row = { revision: number; metadata: string };

/** Internal synchronous fence. Never return encrypted key material across an API or binding. */
export function credentialIncarnation(
  sql: SqlStorage,
  member: string | undefined,
  namespace: string,
  key: string,
): string | undefined {
  const row =
    member === undefined
      ? sql
          .exec<{ wrapped: string }>(
            'SELECT wrapped FROM vault_entries WHERE namespace = ? AND key = ?',
            namespace,
            key,
          )
          .toArray()[0]
      : sql
          .exec<{ wrapped: string }>(
            'SELECT wrapped FROM member_vault_entries WHERE member = ? AND namespace = ? AND key = ?',
            member,
            namespace,
            key,
          )
          .toArray()[0];
  return row?.wrapped;
}

/** A hash of the random wrapped data key pins an incarnation without decrypting or exposing encrypted key material. */
export async function credentialVersion(
  sql: SqlStorage,
  member: string | undefined,
  namespace: string,
  key: string,
): Promise<string | undefined> {
  const incarnation = credentialIncarnation(sql, member, namespace, key);
  if (!incarnation) return undefined;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(incarnation));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
/** Last synchronous delivery fence. No await may occur between this check and returning the value. */
export function credentialGrantCurrent(
  sql: SqlStorage,
  expected: {
    org: string;
    member: string;
    profile: string;
    scope: 'org' | 'member';
    revision: number;
    vaultMember: string | undefined;
    namespace: string;
    key: string;
    incarnation: string | undefined;
  },
): boolean {
  return (
    expected.incarnation !== undefined &&
    readProfileCredentials(sql, expected.org, expected.member, expected.profile, expected.scope).revision ===
      expected.revision &&
    credentialIncarnation(sql, expected.vaultMember, expected.namespace, expected.key) === expected.incarnation
  );
}

/** Metadata lives beside profiles, never inside their persona, YAML, pin or transcript. */
export function readProfileCredentials(
  sql: SqlStorage,
  org: string,
  member: string,
  profile: string,
  scope: 'org' | 'member',
) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS profile_credentials (org TEXT NOT NULL, member TEXT NOT NULL, profile TEXT NOT NULL, revision INTEGER NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY (org, member, profile))',
  );
  const row = sql
    .exec<Row>(
      'SELECT revision, metadata FROM profile_credentials WHERE org = ? AND member = ? AND profile = ?',
      org,
      member,
      profile,
    )
    .toArray()[0];
  return {
    revision: row?.revision ?? 0,
    references: parseCloudCredentialReferences(row ? JSON.parse(row.metadata) : [], scope),
  };
}
export function writeProfileCredentials(
  sql: SqlStorage,
  org: string,
  member: string,
  profile: string,
  revision: number,
  references: CloudCredentialReference[],
): boolean {
  const metadata = JSON.stringify(references);
  const rows =
    revision === 0
      ? sql.exec(
          'INSERT INTO profile_credentials (org, member, profile, revision, metadata) VALUES (?, ?, ?, 1, ?) ON CONFLICT DO NOTHING RETURNING revision',
          org,
          member,
          profile,
          metadata,
        )
      : sql.exec(
          'UPDATE profile_credentials SET revision = revision + 1, metadata = ? WHERE org = ? AND member = ? AND profile = ? AND revision = ? RETURNING revision',
          metadata,
          org,
          member,
          profile,
          revision,
        );
  return rows.toArray().length === 1;
}
