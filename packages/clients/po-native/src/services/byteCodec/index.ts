import { bindNativeByteCodec } from '@agimon-ai/po-core/native';
import { fromByteArray, toByteArray } from 'react-native-quick-base64';

// Extensions receive the same ESM singleton through hostModules, not a separate CJS binding.
bindNativeByteCodec({
  // quick-base64 handles offset views, but only accepts ArrayBuffer-backed storage.
  encode: (bytes, urlSafe) => fromByteArray(bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice(), urlSafe),
  // quick-base64 constructs this view over the ArrayBuffer returned by its native module.
  decode: (text) => toByteArray(text) as Uint8Array<ArrayBuffer>,
});
