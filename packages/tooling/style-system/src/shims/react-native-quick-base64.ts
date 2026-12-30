// The real package binds a JSI TurboModule at import; previews use the browser codec.
export const fromByteArray = (bytes: Uint8Array, urlSafe = false): string => {
  const text = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  return urlSafe ? text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : text;
};
export const toByteArray = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
