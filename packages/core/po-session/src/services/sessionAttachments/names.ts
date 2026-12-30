const encoder = new TextEncoder();
const MAX_NAME_BYTES = 200;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * One plain file name: no separators or control characters, and no leading dot, so
 * an attachment is never hidden and never `.` or `..`. Cut on a code point boundary
 * to fit common file-name limits.
 */
export function attachmentName(name: string): string {
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  const plain = name.replace(/[\u0000-\u001f\u007f\uD800-\uDFFF/\\]/gu, '').replace(/^\.+/u, '');
  let fitted = '';
  for (const character of plain) {
    if (encoder.encode(fitted + character).length > MAX_NAME_BYTES) break;
    fitted += character;
  }
  return fitted === '' ? 'file' : fitted;
}
