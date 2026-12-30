import {
  encodePoClientMetadata,
  normalizeClientDeviceName,
  poClientMetadataFrom,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import {
  bindClientMetadata,
  createClientIdentity,
  refreshClientDeviceName as refreshIdentityDeviceName,
  type ClientIdentity,
} from '@agimon-ai/po-web-security/browser';

export interface NativeIdentityOptions {
  randomId(): string;
  clientKind: 'ios' | 'android';
  defaultName: string;
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  now(): number;
}

let ready: Promise<ClientIdentity<PoClientMetadata>> | undefined;
let active: ClientIdentity<PoClientMetadata> | undefined;

export function currentClientMetadata(): PoClientMetadata {
  if (!active) throw new Error('Client identity is not ready.');
  return active.current();
}

/** The caller supplies this host's admitted HTTP capability, never a global fetch. */
export async function refreshClientDeviceName(request: () => Promise<Response>): Promise<void> {
  await refreshIdentityDeviceName(await initializeClientIdentity(), request);
}

/** SecureStore is injected by the app root, never imported by voice or socket consumers. */
export function initializeClientIdentity(options?: NativeIdentityOptions): Promise<ClientIdentity<PoClientMetadata>> {
  if (ready) return ready;
  if (!options) throw new Error('Client identity requires installation storage at bootstrap.');
  const promise = createClientIdentity<PoClientMetadata>({
    initial: {
      version: 1,
      deviceId: options.randomId(),
      instanceId: options.randomId(),
      clientKind: options.clientKind,
      deviceName:
        normalizeClientDeviceName(options.defaultName) ?? (options.clientKind === 'ios' ? 'iPhone' : 'Android'),
      nameUpdatedAt: options.now(),
    },
    async read() {
      const text = await options.read();
      return text ? (JSON.parse(text) as unknown) : undefined;
    },
    write: (metadata) => options.write(JSON.stringify(metadata)),
    parse(value) {
      const result = poClientMetadataFrom({ preface: { poClient: value } });
      return result.status === 'ok' ? result.metadata : undefined;
    },
    normalizeName: normalizeClientDeviceName,
    now: () => options.now(),
    exclusive: serial,
  }).then((identity) => {
    active = identity;
    bindClientMetadata(
      () => encodePoClientMetadata(identity.current()),
      (name, timestamp) => identity.updateName(name, timestamp),
    );
    return identity;
  });
  ready = promise;
  promise.catch(() => {
    if (ready === promise) ready = undefined;
  });
  return promise;
}

let tail: Promise<unknown> = Promise.resolve();
function serial<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation);
  tail = result.catch(() => undefined);
  return result;
}
