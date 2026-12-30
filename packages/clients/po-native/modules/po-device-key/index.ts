import { requireNativeModule } from 'expo-modules-core';
import { fromByteArray, toByteArray } from 'react-native-quick-base64';

export type DeviceKeyAssurance = 'hardware' | 'software';
export interface DevicePublicKey {
  /** Base64url DER SubjectPublicKeyInfo, EC P-256. Never private key material. */
  publicKey: string;
  assurance: DeviceKeyAssurance;
}

interface NativeDeviceKey {
  generateKey(alias: string, options: { requireBiometrics: boolean }): Promise<DevicePublicKey>;
  getPublicKey(alias: string): Promise<DevicePublicKey>;
  sign(alias: string, message: string): Promise<string>;
  deleteKey(alias: string): Promise<void>;
}

let loaded: NativeDeviceKey | undefined;
/** Resolved on first use, so hosts without the native module (story renderers) can still import screens. */
const native = (): NativeDeviceKey => (loaded ??= requireNativeModule<NativeDeviceKey>('PoDeviceKey'));

function checkAlias(alias: string): void {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(alias)) throw new Error('Invalid device key alias');
}

function base64url(bytes: Uint8Array): string {
  return fromByteArray(bytes).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

/** Native ECDSA returns short-form DER for P-256. Convert to verifier's IEEE P1363 format. */
function signature(der: Uint8Array): Uint8Array {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw new Error('Invalid P-256 signature');
  const raw = new Uint8Array(64);
  let offset = 2;
  for (let component = 0; component < 2; component++) {
    if (der[offset++] !== 2) throw new Error('Invalid P-256 signature');
    const length = der[offset++];
    if (!length || length > 33 || offset + length > der.length) throw new Error('Invalid P-256 signature');
    let integer = der.subarray(offset, offset + length);
    if (integer[0] & 0x80) throw new Error('Invalid P-256 signature');
    if (integer.length > 1 && integer[0] === 0) integer = integer.subarray(1);
    if (integer.length > 32 || integer.every((byte) => byte === 0)) throw new Error('Invalid P-256 signature');
    raw.set(integer, component * 32 + 32 - integer.length);
    offset += length;
  }
  if (offset !== der.length) throw new Error('Invalid P-256 signature');
  return raw;
}

/** Existing aliases fail rather than silently rotating an enrolled device key. */
export async function generateKey(alias: string, options: { requireBiometrics: boolean }): Promise<DevicePublicKey> {
  checkAlias(alias);
  if (typeof options.requireBiometrics !== 'boolean') throw new Error('requireBiometrics must be explicit');
  return native().generateKey(alias, options);
}

export async function getPublicKey(alias: string): Promise<DevicePublicKey> {
  checkAlias(alias);
  return native().getPublicKey(alias);
}

/** Sign original bytes, not a digest. Native code applies SHA-256 exactly once. */
export async function sign(alias: string, bytes: Uint8Array): Promise<string> {
  checkAlias(alias);
  const der = await native().sign(alias, fromByteArray(bytes));
  return base64url(signature(toByteArray(der)));
}

export async function deleteKey(alias: string): Promise<void> {
  checkAlias(alias);
  return native().deleteKey(alias);
}
