const LABEL_MAX_LENGTH = 48;

/** Keeps a repository or worktree name usable as one path segment. */
export function sanitizeSyncLabel(value: string, fallback: string): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[._-]+|[._-]+$/gu, '')
    .slice(0, LABEL_MAX_LENGTH)
    .replace(/[._-]+$/gu, '');
  return normalized === '' || normalized === '.' || normalized === '..' ? fallback : normalized;
}
