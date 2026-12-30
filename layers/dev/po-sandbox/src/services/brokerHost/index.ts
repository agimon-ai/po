import type { PoHostCryptoService, PoHostNetworkService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import { Base64Url } from 'effect/encoding';

import type { BrokerEndpoint } from '../../types/sandboxHarness';
import { resolveBrokeredCredentials } from '../brokerRoutes';
import { createBrokerServer } from '../brokerServer';

type BrokerServer = ReturnType<typeof createBrokerServer>;

const SOCKET_DIRECTORY_PREFIX = 'po-broker-';
const SOCKET_FILE_NAME = 'broker.sock';
const OWNER_ONLY_DIRECTORY = 0o700;
const TOKEN_BYTES = 32;
const LOOPBACK = '127.0.0.1';
const LINUX_PLATFORM = 'linux';
const EPHEMERAL_PORT = 0;

export interface RunningBroker {
  /** How a container reaches this broker. */
  endpoint: BrokerEndpoint;
  /** Secret the container presents instead of any real credential. */
  token: string;
  /** Pi provider names the session may reach. */
  providers: string[];
  /** Host environment variables whose value the container receives as the token. */
  withheldEnv: string[];
  stop(): Promise<void>;
}

export interface StartBrokerOptions {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** POSIX permission setter injected from the host platform. */
  readonly setMode: (filePath: string, mode: number) => Promise<void>;
  /** Native constant-time byte comparison injected from HostCrypto. */
  readonly timingSafeEqual: PoHostCryptoService['timingSafeEqual'];
  /** Host network HTTP proxy server factory injected from HostNetwork. */
  readonly createHttpProxyServer: NonNullable<PoHostNetworkService['createHttpProxyServer']>;
  environment: Readonly<Record<string, string | undefined>>;
  onDenied?: (reason: string) => void;
  /** Host operating system platform injected from HostProcess. */
  readonly platform: string;
  /**
   * Fixed directory to hold the socket instead of a fresh temporary one.
   *
   * A reused container keeps the mounts it was created with, so a dev
   * container has to find the socket at the same path on every launch.
   */
  socketDirectory?: string;
  /** Forces the loopback transport even where a socket would work. */
  forceLoopback?: boolean;
}

/**
 * Starts the host-side provider broker for one sandboxed session.
 *
 * Answers undefined when the host holds no brokerable credential, which keeps
 * a session that authenticates some other way on the unbrokered path instead
 * of failing it.
 */
export async function startBroker(options: StartBrokerOptions): Promise<RunningBroker | undefined> {
  const resolved = resolveBrokeredCredentials(options.environment);
  if (resolved.length === 0) return undefined;

  const tokenBytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(tokenBytes);
  const token = Base64Url.encode(tokenBytes);
  const credentials = new Map(resolved.map((credential) => [credential.route.provider, credential]));
  const server = createBrokerServer({
    credentials,
    token,
    timingSafeEqual: options.timingSafeEqual,
    createHttpProxyServer: options.createHttpProxyServer,
    onDenied: options.onDenied,
  });

  const useSocket = options.platform === LINUX_PLATFORM && options.forceLoopback !== true;
  const { endpoint, dispose } = useSocket
    ? await listenOnSocket(options.path, options.fs, options.setMode, server, options.socketDirectory)
    : await listenOnLoopback(server);

  return {
    endpoint,
    token,
    providers: resolved.map((credential) => credential.route.provider),
    withheldEnv: resolved.map((credential) => credential.envName),
    stop: () => stopBroker(server, dispose),
  };
}

/**
 * Native Linux shares a kernel with the container, so a bind-mounted socket
 * needs no port and is reachable as an ordinary file.
 */
async function listenOnSocket(
  path: Path.Path,
  fs: FileSystem,
  setMode: (filePath: string, mode: number) => Promise<void>,
  server: BrokerServer,
  fixedDirectory?: string,
): Promise<{ endpoint: BrokerEndpoint; dispose: () => Promise<void> }> {
  const socketDirectory =
    fixedDirectory ?? getOrThrow(await fs.createTempDir(SOCKET_DIRECTORY_PREFIX, BACKGROUND_CONTEXT));
  getOrThrow(await fs.createDir(socketDirectory, { recursive: true }, BACKGROUND_CONTEXT));
  await setMode(socketDirectory, OWNER_ONLY_DIRECTORY);
  const socketPath = path.join(socketDirectory, SOCKET_FILE_NAME);
  // A previous session that died without closing leaves the node behind, and
  // bind fails on an existing path.
  getOrThrow(await fs.remove(socketPath, { force: true }, BACKGROUND_CONTEXT));
  await server.listenSocket(socketPath);
  return {
    endpoint: { transport: 'unix', socketDirectory },
    // A fixed directory outlives the session that borrowed it.
    dispose: async () => {
      getOrThrow(
        await fs.remove(
          fixedDirectory ? socketPath : socketDirectory,
          fixedDirectory ? { force: true } : { recursive: true, force: true },
          BACKGROUND_CONTEXT,
        ),
      );
    },
  };
}

/**
 * Everywhere else the container runs in its own virtual machine, which cannot
 * connect to a host unix socket even when the file is shared through: the
 * connect fails with ENOTSUP. Loopback keeps the broker off the network while
 * still being reachable through the engine's host gateway, and the session
 * token is what stops another local process from using it.
 */
async function listenOnLoopback(server: BrokerServer): Promise<{ endpoint: BrokerEndpoint; dispose: () => void }> {
  const { port } = await server.listenTcp(LOOPBACK, EPHEMERAL_PORT);
  return { endpoint: { transport: 'tcp', port }, dispose: () => undefined };
}

async function stopBroker(server: BrokerServer, dispose: () => void | Promise<void>): Promise<void> {
  await server.close();
  await dispose();
}
