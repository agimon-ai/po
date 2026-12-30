import { Brand, type Path } from 'effect';

import { containerEnvironment } from '../containerEnvironment';
import {
  BROKER_ADDRESS_ENV,
  BROKER_PORT_ENV,
  BROKER_PROVIDERS_ENV,
  BROKER_SOCKET_CONTAINER_PATH,
  BROKER_SOCKET_ENV,
} from '../sandboxBridge';
import { sha256 } from '../sandboxDigest';
import { CONTAINER_HOME, CONTAINER_TMPDIR, CONTAINER_VOLUME_SEED } from '../sandboxImage';
import type { ContainerUser, WorkspacePlanOptions, WorkspacePlanWorkspace, WorkspaceSeedFileName } from './type';

export const OWNER_LABEL = 'po.owner';
export const WORKSPACE_LABEL = 'po.workspace';
export const PORT_LABEL = 'po.port';
// Mirrored from po-artifact src/constants/artifacts.ts, without a package dependency.
export const HOST_ARTIFACT_DIRECTORY = 'po-host-artifacts';
export const HOST_ARTIFACTS_ENV = 'PO_HOST_ARTIFACTS_DIR';
export const CONTAINER_HOST_ARTIFACTS_PATH = `${CONTAINER_HOME}/${HOST_ARTIFACT_DIRECTORY}`;
/** The auth token file inside the container, mounted read-only from the host. */
export const CONTAINER_TOKEN_PATH = '/run/po/auth-token';
export const SANDBOXES_DIRECTORY = 'sandboxes';
/** Package cache and worktrees: heavy, and not needed on host disk, so they live in volumes over `P`. */
export const VOLUME_SUBDIRECTORIES = ['runtime', 'git'] as const;
/** Measured by spike S7: one cloak page uses about 110 pids. */
const PIDS_LIMIT = '2048';
const LOOPBACK = '127.0.0.1';
const CONTAINER_LISTEN_ADDRESS = '0.0.0.0';
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const MAX_ID_LENGTH = 64;
const HASHED_PREFIX = 'sha-';
const HASH_LENGTH = 32;
const NAME_PREFIX = 'po-ws-';
const SEED_FILE_NAMES: ReadonlySet<WorkspaceSeedFileName> = new Set(['presets.yaml', 'domains.yaml', 'config.yaml']);
const PLAN_ENVIRONMENT: ReadonlySet<string> = new Set(['PO_HOME', 'HOME', 'TMPDIR', HOST_ARTIFACTS_ENV]);
const ENGINE_SOCKETS = ['/var/run/docker.sock', '/run/docker.sock', '/run/podman/podman.sock'];
const SOCKET_SUFFIX = '.sock';
const NO_NEW_PRIVILEGES = 'no-new-privileges';
const CAP_DROP_ALL = '--cap-drop=ALL';
/** Every flag a plan may carry, mapped to whether it takes a value. Anything else is refused. */
const ALLOWED_FLAGS: ReadonlyMap<string, boolean> = new Map([
  ['-d', false],
  ['--init', false],
  [CAP_DROP_ALL, false],
  ['--name', true],
  ['--label', true],
  ['--security-opt', true],
  ['--pids-limit', true],
  ['--user', true],
  ['-p', true],
  ['-v', true],
  ['-w', true],
  ['-e', true],
]);
const REQUIRED_FLAGS = ['-d', '--init', CAP_DROP_ALL, '--security-opt', '--pids-limit', '--user'];

const within = (path: Path.Path, parent: string, child: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** `uid:gid`: every plan names the user, so the server never runs as the image's default root. */
function containerUserArgument(user: ContainerUser): string {
  const valid = (id: number): boolean => Number.isSafeInteger(id) && id >= 0;
  if (!valid(user.uid) || !valid(user.gid))
    throw new Error(`A workspace container cannot run as ${user.uid}:${user.gid}.`);
  return `${user.uid}:${user.gid}`;
}

export type WorkspaceKey = string & Brand.Brand<'WorkspaceKey'>;
const makeKey = Brand.nominal<WorkspaceKey>();

/** A name- and path-safe key: the id itself when it is short and plain, else a digest of it. */
export async function workspaceKey(workspaceId: string): Promise<WorkspaceKey> {
  if (SAFE_ID.test(workspaceId) && workspaceId.length <= MAX_ID_LENGTH) return makeKey(workspaceId);
  return makeKey(HASHED_PREFIX + (await sha256(workspaceId)).slice(0, HASH_LENGTH));
}

export function containerName(key: WorkspaceKey): string {
  return NAME_PREFIX + key;
}

export function volumeName(key: WorkspaceKey, purpose: 'runtime' | 'git' | 'home'): string {
  return `${containerName(key)}-${purpose}`;
}

/** `<poHome>/sandboxes/<key>` before the real path is taken; the lifecycle mounts its real path. */
export function sandboxDirectory(path: Path.Path, poHome: string, key: WorkspaceKey): string {
  return path.join(poHome, SANDBOXES_DIRECTORY, key);
}

function mountPath(path: Path.Path, value: string, what: string): string {
  if (!path.isAbsolute(value)) throw new Error(`The ${what} must be an absolute path: ${value}`);
  // `-v` splits on ':', so a path carrying one would mount something else.
  if (value.includes(':')) throw new Error(`The ${what} cannot contain ':': ${value}`);
  return path.resolve(value);
}

/**
 * The `docker` arguments that run one workspace container. Pure: the lifecycle resolves every input first.
 * The result passes `assertWorkspacePlan`, so a plan that would break the deny list throws instead.
 */
export function workspacePlan(
  path: Path.Path,
  workspace: WorkspacePlanWorkspace & { readonly key: WorkspaceKey },
  options: WorkspacePlanOptions,
): string[] {
  const root = mountPath(path, workspace.root, 'workspace root');
  const sandbox = mountPath(path, options.sandboxDirectory, 'sandbox folder');
  const shelf = mountPath(path, options.hostArtifactsDirectory, 'host Artifacts shelf');
  if (within(path, shelf, path.resolve(options.agentDirectory)))
    throw new Error('The host Artifacts shelf cannot mount the agent directory or a folder holding it.');
  const tokenFile = mountPath(path, options.tokenFile, 'token file');
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)
    throw new Error(`Invalid container port: ${options.port}`);
  const port = String(options.port);
  const args = [
    'run',
    '-d',
    '--name',
    containerName(workspace.key),
    '--label',
    `${OWNER_LABEL}=${options.hubId}`,
    '--label',
    `${WORKSPACE_LABEL}=${workspace.id}`,
    '--label',
    `${PORT_LABEL}=${port}`,
    '--init',
    CAP_DROP_ALL,
    '--security-opt',
    NO_NEW_PRIVILEGES,
    '--pids-limit',
    PIDS_LIMIT,
  ];
  args.push('--user', containerUserArgument(options.user));
  args.push('-p', `${LOOPBACK}:${port}:${port}`);
  args.push('-v', `${root}:${root}`, '-w', root);
  args.push('-v', `${sandbox}:${sandbox}`);
  args.push('-v', `${shelf}:${CONTAINER_HOST_ARTIFACTS_PATH}:rw`);
  for (const purpose of VOLUME_SUBDIRECTORIES)
    args.push('-v', `${volumeName(workspace.key, purpose)}:${path.join(sandbox, purpose)}`);
  args.push('-v', `${volumeName(workspace.key, 'home')}:${CONTAINER_HOME}`);
  for (const seed of options.seedFiles) {
    if (!SEED_FILE_NAMES.has(seed.name)) throw new Error(`Not a Po seed file: ${seed.name}`);
    args.push('-v', `${mountPath(path, seed.hostPath, 'seed file')}:${path.join(sandbox, seed.name)}:ro`);
  }
  args.push('-v', `${tokenFile}:${CONTAINER_TOKEN_PATH}:ro`);
  let brokerSocketPath: string | undefined;
  if (options.broker?.endpoint.transport === 'unix') {
    const directory = mountPath(path, options.broker.endpoint.socketDirectory, 'broker socket directory');
    if (directory.endsWith(SOCKET_SUFFIX)) throw new Error(`A workspace container cannot mount a socket: ${directory}`);
    // Expose only the broker socket, not other entries in its host directory.
    brokerSocketPath = path.join(directory, path.basename(BROKER_SOCKET_CONTAINER_PATH));
    args.push('-v', `${brokerSocketPath}:${BROKER_SOCKET_CONTAINER_PATH}:ro`);
  }
  const environment: [string, string][] = [
    ['PO_HOME', sandbox],
    [HOST_ARTIFACTS_ENV, CONTAINER_HOST_ARTIFACTS_PATH],
    ['HOME', CONTAINER_HOME],
    ['TMPDIR', CONTAINER_TMPDIR],
  ];
  const allowedBrokerEnv = new Set<string>();
  if (options.broker) {
    const brokered = containerEnvironment(options.environment ?? {}, options.broker);
    for (const [name, value] of Object.entries(brokered)) {
      if (PLAN_ENVIRONMENT.has(name)) continue;
      allowedBrokerEnv.add(name);
      environment.push([name, value]);
    }
    for (const name of [
      BROKER_SOCKET_ENV,
      BROKER_PORT_ENV,
      BROKER_ADDRESS_ENV,
      BROKER_PROVIDERS_ENV,
      ...options.broker.withheldEnv,
    ]) {
      allowedBrokerEnv.add(name);
    }
  }
  for (const [name, value] of environment) args.push('-e', `${name}=${value}`);
  args.push(options.image);
  args.push(
    'po-server',
    '--contained',
    '--workspace-id',
    workspace.id,
    '--host',
    CONTAINER_LISTEN_ADDRESS,
    '--web',
    port,
    '--auth-token-file',
    CONTAINER_TOKEN_PATH,
    '--no-session',
  );
  assertWorkspacePlan(path, args, {
    poHome: options.poHome,
    poHomeSources: [sandbox, shelf, tokenFile, ...options.seedFiles.map((seed) => path.resolve(seed.hostPath))],
    brokerSocketPath,
    allowedBrokerEnv: options.broker ? allowedBrokerEnv : undefined,
  });
  return args;
}

/**
 * A one-off run that mounts the workspace's runtime and git volumes on the image's world-writable seed folders.
 * A new, empty volume copies that folder's mode, so the container user can write to it once the workspace plan
 * mounts it over `P/runtime` and `P/git`. A volume that already holds data is left as it is. No network, no
 * capabilities, no host mounts.
 */
export function volumePrimePlan(key: WorkspaceKey, image: string, user: ContainerUser): string[] {
  const args = [
    'run',
    '--rm',
    '--network',
    'none',
    CAP_DROP_ALL,
    '--security-opt',
    NO_NEW_PRIVILEGES,
    '--user',
    containerUserArgument(user),
  ];
  for (const purpose of VOLUME_SUBDIRECTORIES)
    args.push('-v', `${volumeName(key, purpose)}:${CONTAINER_VOLUME_SEED}/${purpose}`);
  args.push('--entrypoint', 'true', image);
  return args;
}

export interface WorkspacePlanPolicy {
  readonly poHome: string;
  /** The only sources under the Po home a plan may mount: `P`, the host shelf, seed files, the token file. */
  readonly poHomeSources: readonly string[];
  /** Explicit host-owned credential broker Unix socket path, if broker mediation is active. */
  readonly brokerSocketPath?: string;
  /** Explicit broker-projected environment variable names allowed alongside PLAN_ENVIRONMENT. */
  readonly allowedBrokerEnv?: ReadonlySet<string>;
}

function assertMount(path: Path.Path, value: string, policy: WorkspacePlanPolicy): void {
  const source = value.split(':')[0] ?? '';
  // A named volume: the engine owns it, and it holds nothing of the host.
  if (!source.startsWith('/')) return;
  const resolved = path.resolve(source);
  const poHome = path.resolve(policy.poHome);
  if (within(path, resolved, poHome))
    throw new Error(`A workspace container cannot mount the Po home or a folder holding it: ${source}`);
  if (within(path, poHome, resolved) && !policy.poHomeSources.some((allowed) => path.resolve(allowed) === resolved))
    throw new Error(`A workspace container cannot mount this Po home folder: ${source}`);
  const isAllowedBrokerSocket =
    policy.brokerSocketPath !== undefined && path.resolve(policy.brokerSocketPath) === resolved;
  if (
    ENGINE_SOCKETS.some((socket) => within(path, resolved, socket)) ||
    (resolved.endsWith(SOCKET_SUFFIX) && !isAllowedBrokerSocket)
  )
    throw new Error(`A workspace container cannot mount a socket: ${source}`);
}

function assertFlag(path: Path.Path, flag: string, value: string | undefined, policy: WorkspacePlanPolicy): void {
  if (flag === '--security-opt' && value !== NO_NEW_PRIVILEGES)
    throw new Error(`A workspace container cannot set --security-opt ${value}.`);
  if (flag === '-p' && !value?.startsWith(`${LOOPBACK}:`))
    throw new Error(`A workspace container publishes on ${LOOPBACK} only, not ${value}.`);
  if (flag === '-v' && value !== undefined) assertMount(path, value, policy);
  if (flag === '-e') {
    const name = value?.split('=')[0] ?? '';
    if (name === HOST_ARTIFACTS_ENV && value !== `${HOST_ARTIFACTS_ENV}=${CONTAINER_HOST_ARTIFACTS_PATH}`)
      throw new Error('The host Artifacts shelf environment must name its fixed container path.');
    if (!PLAN_ENVIRONMENT.has(name) && !policy.allowedBrokerEnv?.has(name))
      throw new Error(`A workspace container cannot receive ${name}.`);
  }
}

/**
 * The deny list, enforced as an allowlist over the engine options: host networking, `--privileged`, `--cap-add`,
 * `--device`, `--pid`, `--ipc`, other security options, free-form flags, `DISPLAY`, credentials, sockets, and the
 * Po home or its agent folder are all refused because nothing outside the list passes.
 */
export function assertWorkspacePlan(path: Path.Path, args: readonly string[], policy: WorkspacePlanPolicy): void {
  if (args[0] !== 'run') throw new Error('A workspace plan starts with run.');
  const seen = new Set<string>();
  let index = 1;
  for (; index < args.length; index += 1) {
    const flag = args[index] as string;
    if (!flag.startsWith('-')) break;
    const takesValue = ALLOWED_FLAGS.get(flag);
    if (takesValue === undefined) throw new Error(`A workspace container cannot take ${flag}.`);
    const value = takesValue ? args[(index += 1)] : undefined;
    if (takesValue && value === undefined) throw new Error(`${flag} needs a value.`);
    assertFlag(path, flag, value, policy);
    seen.add(flag);
  }
  if (index >= args.length) throw new Error('A workspace plan names an image.');
  for (const flag of REQUIRED_FLAGS) if (!seen.has(flag)) throw new Error(`A workspace plan needs ${flag}.`);
}
