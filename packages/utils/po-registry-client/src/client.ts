import {
  isRegistryRequest,
  isRegistryResponse,
  isRegistryError,
  registryOperations,
  type RegistryOperation,
  type RegistryRequest,
  type RegistryResponse,
  type RegistryErrorCode,
} from '@agimon-ai/po-contract/registry';

export interface RegistryClient {
  request<Op extends RegistryOperation>(op: Op, body: RegistryRequest<Op>): Promise<RegistryResponse<Op>>;
}
export interface RegistryClientOptions {
  environment: Readonly<Record<string, string | undefined>>;
  homeDirectory: string;
  path: { join(...parts: string[]): string; resolve(...parts: string[]): string };
  /** Must reject non-private descriptors and unsafe server directories. */
  readPrivateFile: (file: string) => Promise<string>;
  fetch: typeof fetch;
  timeoutMs?: number;
}
const messages: Record<RegistryErrorCode, string> = {
  PO_SERVER_UNAVAILABLE: 'Po server unavailable. Start the local Po server for this home and try again.',
  PO_REGISTRY_UNAUTHORIZED: 'Po host control refused registry access.',
  PO_REGISTRY_CONFLICT: 'Registry resource already claimed.',
  PO_REGISTRY_STALE_LEASE: 'Registry lease is stale.',
  PO_OS_CAPABILITY_UNAVAILABLE: 'Required host OS capability unavailable.',
};
export class RegistryClientError extends Error {
  constructor(readonly code: RegistryErrorCode) {
    super(messages[code]);
    this.name = 'RegistryClientError';
  }
}
function descriptorFile({ environment, homeDirectory, path }: RegistryClientOptions) {
  function resolve(dir: string) {
    if (dir === '~') return homeDirectory;
    return dir.startsWith('~/') ? path.join(homeDirectory, dir.slice(2)) : path.resolve(homeDirectory, dir);
  }
  const agent = environment.PI_CODING_AGENT_DIR?.trim();
  const directory = agent ? resolve(agent) : path.join(resolve(environment.PO_HOME?.trim() || '.po'), 'agent');
  return path.join(directory, 'server', 'host-control.json');
}
function unavailable() {
  return new RegistryClientError('PO_SERVER_UNAVAILABLE');
}
async function attempt<Op extends RegistryOperation>(
  options: RegistryClientOptions,
  op: Op,
  body: string,
  signal: AbortSignal,
): Promise<RegistryResponse<Op>> {
  const { port, hostControlToken, bootId } = JSON.parse(await options.readPrivateFile(descriptorFile(options)));
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof bootId !== 'string' ||
    !bootId.trim() ||
    typeof hostControlToken !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(hostControlToken)
  )
    throw unavailable();
  signal.throwIfAborted();
  const route = registryOperations[op];
  const response = await options.fetch('http://127.0.0.1:' + port + route.path, {
    method: route.method,
    body,
    signal,
    redirect: 'error',
    credentials: 'omit',
    headers: { 'content-type': 'application/json', 'x-po-host-control': hostControlToken, 'x-po-csrf': '1' },
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (isRegistryError(value)) throw new RegistryClientError(value.code);
    if (response.status === 401 || response.status === 403) throw new RegistryClientError('PO_REGISTRY_UNAUTHORIZED');
    throw unavailable();
  }
  if (!isRegistryResponse(op, value)) throw unavailable();
  return value;
}

/** Only reads are automatically replayed. Explicit mutation retries must reuse the original idempotencyKey. */
const reads = new Set<RegistryOperation>(['session/list', 'session/get', 'process/status', 'lease/lookup']);
export function createRegistryClient(options: RegistryClientOptions): RegistryClient {
  const timeout = options.timeoutMs ?? 5000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60000 || !options.homeDirectory.trim())
    throw unavailable();
  return {
    async request<Op extends RegistryOperation>(op: Op, input: RegistryRequest<Op>) {
      const body = JSON.stringify(input);
      if (!Object.hasOwn(registryOperations, op) || !isRegistryRequest(op, JSON.parse(body)))
        throw new TypeError('Invalid registry request.');
      for (let index = 0; ; index++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
          const deadline = new Promise<never>((_, reject) =>
            controller.signal.addEventListener('abort', () => reject(unavailable()), { once: true }),
          );
          return await Promise.race([attempt(options, op, body, controller.signal), deadline]);
        } catch (cause) {
          const error = cause instanceof RegistryClientError ? cause : unavailable();
          if (
            index ||
            !reads.has(op) ||
            (error.code !== 'PO_SERVER_UNAVAILABLE' && error.code !== 'PO_REGISTRY_UNAUTHORIZED')
          )
            throw error;
        } finally {
          clearTimeout(timer);
        }
      }
    },
  };
}
