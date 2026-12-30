/** Native byte conversion supplied by the app shell. */
export interface NativeByteCodec {
  encode(bytes: Uint8Array, urlSafe: boolean): string;
  decode(base64: string): Uint8Array<ArrayBuffer>;
}
