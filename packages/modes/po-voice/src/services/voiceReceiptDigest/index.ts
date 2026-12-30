/** Receipt identity is SHA-256 over the ordered JSON tuple, encoded as UTF-8. */
export async function voiceReceiptDigest(fields: readonly unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
