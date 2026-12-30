/** Owner-only modes for private JSON files and the directories created for them. */
export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIRECTORY_MODE = 0o700;

/** The on-disk form: two-space indent and a trailing newline. */
export function serializePrivateJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
