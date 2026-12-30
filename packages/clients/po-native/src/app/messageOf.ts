/** The error's own message, or a readable fallback for anything else that was thrown. */
export function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}
