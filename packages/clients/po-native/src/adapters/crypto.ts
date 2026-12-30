import { TextDecoder as StrictTextDecoder, TextEncoder as Utf8TextEncoder } from '@zxing/text-encoding';
import { install } from 'react-native-quick-crypto';

/** Must run before importing the protocol or browser security entrypoints. */
export function installNativeCrypto(): void {
  install();
  if (!hasStrictDecoder()) {
    Object.defineProperty(globalThis, 'TextDecoder', { value: StrictTextDecoder, configurable: true, writable: true });
  }
  if (typeof globalThis.TextEncoder !== 'function') {
    Object.defineProperty(globalThis, 'TextEncoder', { value: Utf8TextEncoder, configurable: true, writable: true });
  }
  if (!hasStrictDecoder() || !globalThis.crypto?.subtle) {
    throw new Error('Native crypto or strict UTF-8 decoding is unavailable.');
  }
}

export function hasStrictDecoder(): boolean {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    if (decoder.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])) !== '\ufeffa') return false;
    try {
      decoder.decode(new Uint8Array([0xc0, 0xaf]));
      return false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}
