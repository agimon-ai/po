import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export const PO_DB_IDENTIFIER_MAX_LENGTH = 63;
export const PO_DB_PREFIX_MAX_LENGTH = PO_DB_IDENTIFIER_MAX_LENGTH - '_migrations_log'.length;
const identifier = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
const reserved = /^(?:sqlite|po_host|po_sessions|po_db)/u;
const digest = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)).subarray(0, 4));

/**
 * Append the first eight hex digits of SHA-256 of the full package name. This keeps
 * identifiers stable across builds and distinguishes names that normalize to the same stem.
 */
export function sanitizePluginDbPrefix(packageName: string): string {
  const tokens = packageName.toLowerCase().match(/[a-z0-9]+/gu);
  if (!tokens || packageName.trim() !== packageName || packageName.includes('\0')) {
    throw new Error('Expected a canonical package name for plugin storage');
  }
  let stem = tokens.join('_');
  if (reserved.test(stem) || !/^[a-z]/u.test(stem)) stem = 'pkg_' + stem;
  return stem.slice(0, 20).replace(/_$/u, '') + '_' + digest(packageName);
}

/** Keep the complete owner prefix even when PostgreSQL would truncate a long identifier. */
export function formatPluginDbObjectName(prefix: string, logicalName: string): string {
  if (!identifier.test(prefix) || reserved.test(prefix) || prefix.length > PO_DB_PREFIX_MAX_LENGTH) {
    throw new Error('Invalid plugin database prefix: ' + prefix);
  }
  if (!identifier.test(logicalName)) throw new Error('Invalid logical database name: ' + logicalName);
  const name = prefix + '_' + logicalName;
  if (name.length <= PO_DB_IDENTIFIER_MAX_LENGTH) return name;
  const suffix = '_' + digest(logicalName);
  return name.slice(0, PO_DB_IDENTIFIER_MAX_LENGTH - suffix.length).replace(/_$/u, '') + suffix;
}
