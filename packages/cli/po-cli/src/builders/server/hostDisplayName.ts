const HOST_DISPLAY_NAME_LIMIT = 64;

/**
 * The computer name a paired phone shows by default ("Studio-Mac.local" becomes "Studio-Mac").
 * The phone keeps any name the person chose; this is only the starting label.
 */
export function hostDisplayName(hostname: string): string | undefined {
  const name = hostname
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .replace(/\.(local|lan|home|localdomain)$/iu, '')
    .slice(0, HOST_DISPLAY_NAME_LIMIT)
    .trim();
  return name && name !== 'localhost' ? name : undefined;
}
