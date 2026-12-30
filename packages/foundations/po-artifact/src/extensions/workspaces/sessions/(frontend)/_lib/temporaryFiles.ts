/** Matching links is presentation only. The server independently selects and guards the root. */
export function temporaryFileReference(reference: string, root: string | undefined): string | undefined {
  const value = reference.trim();
  const prefix = 'temporary:';
  let relative: string;
  if (value.startsWith(prefix)) relative = value.slice(prefix.length);
  else {
    if (!root || !root.startsWith('/')) return undefined;
    const base = root.replace(/\/+$/u, '');
    if (!value.startsWith(`${base}/`)) return undefined;
    relative = value.slice(base.length + 1);
  }
  if (
    !relative ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    relative.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return undefined;
  return relative;
}
