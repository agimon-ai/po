import { requireOptionalNativeModule } from 'expo-modules-core';
import { fromByteArray, toByteArray } from 'react-native-quick-base64';

interface NativeBundleStore {
  read(scope: string, path: string): Promise<string | null>;
  write(scope: string, path: string, base64: string): Promise<void>;
  remove(scope: string, path: string): Promise<void>;
  clear(scope: string): Promise<void>;
  list(scope: string, directory: string): Promise<string[]>;
}

let loaded: NativeBundleStore | null | undefined;
const native = (): NativeBundleStore | null =>
  loaded === undefined ? (loaded = requireOptionalNativeModule<NativeBundleStore>('PoBundleStore')) : loaded;

/** The durable store for one host's bundles, or undefined in a build without the native module. */
export function bundleStore(scope: string) {
  const store = native();
  if (store === null) return undefined;
  return {
    async read(path: string): Promise<Uint8Array | undefined> {
      const base64 = await store.read(scope, path);
      return base64 === null ? undefined : toByteArray(base64);
    },
    write: (path: string, bytes: Uint8Array) => store.write(scope, path, fromByteArray(bytes)),
    remove: (path: string) => store.remove(scope, path),
    clear: () => store.clear(scope),
    list: (directory: string) => store.list(scope, directory),
  };
}
