/** A short, stable fingerprint of a string; enough to separate two paths in an id. */
function fingerprint(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** The transient tab id for one file; stable, so reopening focuses rather than duplicates. */
export function fileTabId(filePath: string): string {
  // The id reaches a URL, so anything outside the safe set becomes a dash, and
  // the path's own fingerprint keeps two similarly-named files apart.
  const slug = filePath.replaceAll(/[^a-zA-Z0-9]+/gu, '-').replace(/^-|-$/gu, '');
  return `files-file-${fingerprint(filePath)}-${slug.slice(-40)}`;
}
