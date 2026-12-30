/** Keep optimizer-owned values private to this session, never in the Worker's process environment. */
export function cacheEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return { ...environment };
}
