/**
 * Owner context
 *
 * Request-scoped identity for the agent ("owner") that issued a tool call.
 * Multiple concurrent agents share one browse-tool HTTP runtime and one
 * BrowserService/PageRegistry; the owner id lets the runtime attribute pages to
 * the agent that created them so concurrent agents on the same profile do not
 * close each other's browser or grab each other's tab.
 *
 * The identity is the agent launch itself: agent launchers export
 * `AGENT_SESSION_ID` (see tools/harness/agent-otel-env.sh), which every child
 * process inherits. Both the MCP proxy and the CLI resolve the same value, so a
 * page created through one path is usable through the other within one agent and
 * refused to every other agent. Workflow ids are deliberately ranked below it: a
 * run id is shared by every job in the run and so cannot isolate agents.
 *
 * The id is propagated to the stateless HTTP layer via the `X-Browse-Owner`
 * header and made ambient through AsyncLocalStorage so it reaches BrowserService
 * / PageRegistry / BaseTool without threading it through
 * every tool signature. Callers without an owner run unscoped, and pages without
 * an owner (extension and websocket registered) stay usable by anyone.
 */

import type { Path } from 'effect';

import type { AsyncContextCarrier, AsyncContextService } from '../types/index.js';
import { resolveWorkspaceRoot, type WorkspaceRootFs } from './workspaceRoot.js';
/** HTTP header carrying the owner id from the proxy to the HTTP runtime. */
export const OWNER_HEADER = 'x-browse-owner';
/** HTTP header binding a request to one browser profile (identity). */
export const PROFILE_HEADER = 'x-browse-profile';
export const OUTPUT_DIRECTORY_HEADER = 'x-browse-output-directory';
export const BROWSE_TOOL_OWNER_ENV = 'BROWSE_TOOL_OWNER';
export const BROWSE_TOOL_PROFILE_ENV = 'BROWSE_TOOL_PROFILE';
/** Per-launch agent session id exported by the agent launchers. */
export const AGENT_SESSION_ID_ENV = 'AGENT_SESSION_ID';
/** Po session id, set by po-runner on every command it launches. */
export const PO_SESSION_ID_ENV = 'PO_SESSION_ID';
/** Active Po profile name, exported into the Po process env. */
export const PO_PROFILE_ENV = 'PO_PROFILE';

const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

interface RequestContext {
  ownerId?: string;
  profileName?: string;
  outputDirectory?: string;
  /** Nobody is watching this call, such as a background or child run. */
  unattended?: boolean;
  liveRetention?: 'ephemeral' | 'record';
  environmentId?: string;
}

export interface OwnerContextHost {
  lstat(path: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean }>;
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<string | undefined>;
  realpath(path: string): Promise<string>;
  tmpdir(): string;
  sha256Hex(data: string | Uint8Array): string;
}

let boundOwnerAsyncContext: AsyncContextService | undefined;
let requestStorage: AsyncContextCarrier<RequestContext> | undefined;
let boundOwnerHost: OwnerContextHost | undefined;

/** Bind owner context storage to the host AsyncContext service. */
export function bindOwnerAsyncContext(asyncContext: AsyncContextService): void {
  if (requestStorage && boundOwnerAsyncContext === asyncContext) return;
  boundOwnerAsyncContext = asyncContext;
  requestStorage = asyncContext.create<RequestContext>();
}

/** Bind owner context filesystem, temp directory, and crypto host services. */
export function bindOwnerContextHost(host: OwnerContextHost): void {
  boundOwnerHost = host;
}
/**
 * Runs `fn` with `ownerId` (and optionally a bound `profileName`) as the ambient
 * request context. When all are undefined the function runs unscoped
 * (preserving sessionless CLI/HTTP behaviour).
 */
function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value);
}

export function runWithOwner<T>(
  ownerId: string | undefined,
  fn: () => T,
  profileName?: string,
  outputDirectory?: string,
  unattended?: boolean,
  liveRetention?: RequestContext['liveRetention'],
  environmentId?: string,
  paths?: Pick<Path.Path, 'isAbsolute'>,
): T {
  const checkAbsolute = paths ? (value: string) => paths.isAbsolute(value) : isAbsolutePath;
  if (outputDirectory && (!ownerId || !checkAbsolute(outputDirectory) || outputDirectory.includes('\0'))) {
    throw new Error('Browser output requires an owner and an absolute session directory.');
  }
  if (
    !liveRetention &&
    !ownerId &&
    !profileName &&
    !outputDirectory &&
    !unattended &&
    environmentId === undefined &&
    !requestStorage?.current()
  )
    return fn();
  if (!requestStorage) {
    throw new Error('runWithOwner requires AsyncContext to be bound from composition.');
  }
  return requestStorage.run(
    {
      ownerId: ownerId || undefined,
      profileName: profileName || undefined,
      outputDirectory,
      unattended,
      liveRetention: currentLiveRetention() ?? liveRetention,
      environmentId,
    },
    fn,
  );
}

/** Hooks inherit this restriction, including nested binds with another owner. */
export function currentLiveRetention() {
  return requestStorage?.current()?.liveRetention;
}

/** Stable environment ID bound to the current request context, if any. */
export function currentEnvironmentId(): string | undefined {
  return requestStorage?.current()?.environmentId;
}

/** Resolves inspectable output per request, never from the shared daemon environment. */
export async function browserOutputDirectory(
  paths: Pick<Path.Path, 'join'>,
  host: Pick<OwnerContextHost, 'lstat' | 'mkdir' | 'realpath' | 'tmpdir'> | undefined = boundOwnerHost,
): Promise<string> {
  if (currentLiveRetention() !== undefined) throw new Error('live_browse_output_not_allowed');
  if (!host) {
    throw new Error('browserOutputDirectory requires OwnerContextHost to be provided or bound from composition.');
  }
  const root = requestStorage?.current()?.outputDirectory;
  if (!root) return host.tmpdir();
  await host.mkdir(root, { recursive: true, mode: 0o700 });
  const info = await host.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || (await host.realpath(root)) !== root) {
    throw new Error('Unsafe browser session output directory.');
  }
  const directory = paths.join(root, 'browser');
  await host.mkdir(directory, { recursive: true, mode: 0o700 });
  const outputInfo = await host.lstat(directory);
  if (!outputInfo.isDirectory() || outputInfo.isSymbolicLink() || (await host.realpath(directory)) !== directory) {
    throw new Error('Unsafe browser output directory.');
  }
  return directory;
}

export async function browserOutputPath(
  filename: string,
  paths: Pick<Path.Path, 'basename' | 'join'>,
  host?: Pick<OwnerContextHost, 'lstat' | 'mkdir' | 'realpath' | 'tmpdir'>,
): Promise<string> {
  if (filename !== paths.basename(filename) || filename === '.' || filename === '..' || filename.includes('\0')) {
    throw new Error('Browser output filename must not contain a directory.');
  }
  return paths.join(await browserOutputDirectory(paths, host), filename);
}

/** Returns the ambient owner id for the current async context, if any. */
export function getCurrentOwnerId(): string | undefined {
  return requestStorage?.current()?.ownerId;
}

/** Returns the profile the current request is bound to, if any. */
export function getCurrentProfileName(): string | undefined {
  return requestStorage?.current()?.profileName;
}

/** True when the current request runs with nobody watching. */
export function getCurrentUnattended(): boolean {
  return requestStorage?.current()?.unattended === true;
}

/**
 * Resolves the profile a CLI caller is bound to: `BROWSE_TOOL_PROFILE`, else the
 * active Po profile. Throws on a name the profile store would refuse, so the
 * caller sees the fix instead of a daemon-side failure.
 */
export function resolveBoundProfileName(env: Readonly<Record<string, string | undefined>> = {}): string | undefined {
  const explicit = env[BROWSE_TOOL_PROFILE_ENV]?.trim();
  const name = explicit || env[PO_PROFILE_ENV]?.trim();
  if (!name) {
    return undefined;
  }
  if (!PROFILE_NAME_PATTERN.test(name)) {
    const source = explicit ? BROWSE_TOOL_PROFILE_ENV : PO_PROFILE_ENV;
    throw new Error(
      `${source}="${name}" is not a valid browser profile name (letters, digits, ".", "_", "-"). Set ${BROWSE_TOOL_PROFILE_ENV} to a valid name.`,
    );
  }
  return name;
}

export interface ResolveOwnerIdOptions {
  ownerId?: string;
  env?: Readonly<Record<string, string | undefined>>;
  cwd?: string;
  paths?: Pick<Path.Path, 'basename' | 'resolve' | 'join' | 'dirname'>;
  crypto?: Pick<OwnerContextHost, 'sha256Hex'>;
  fs?: WorkspaceRootFs;
}
export function resolveOwnerId(
  options: ResolveOwnerIdOptions = {},
  paths: Pick<Path.Path, 'basename' | 'resolve' | 'join' | 'dirname'> | undefined = options.paths,
): string {
  if (options.ownerId && options.ownerId.trim().length > 0) {
    return options.ownerId.trim();
  }

  const env = options.env ?? {};
  const envOwner = env[BROWSE_TOOL_OWNER_ENV];
  if (envOwner && envOwner.trim().length > 0) {
    return envOwner.trim();
  }

  // Per agent launch, and the only value that isolates concurrent agents from
  // each other. Ranked above the workflow ids, which every job in a run shares.
  const agentSession = env[AGENT_SESSION_ID_ENV];
  if (agentSession && agentSession.trim().length > 0) {
    return `agent-${agentSession.trim()}`;
  }

  const poSession = env[PO_SESSION_ID_ENV];
  if (poSession && poSession.trim().length > 0) {
    return `po-${poSession.trim()}`;
  }

  const workflowOwner =
    env.BROWSE_TOOL_WORKFLOW_OWNER ??
    env.WORKFLOW_RUN_ID ??
    env.AGIFLOW_WORKFLOW_RUN_ID ??
    (env.WORKFLOW_RUN_DIR ? (paths ? paths.basename(env.WORKFLOW_RUN_DIR) : undefined) : undefined);
  if (workflowOwner && workflowOwner.trim().length > 0) {
    return workflowOwner.trim();
  }

  if (!paths) {
    throw new Error('paths is required to resolve workspace root for owner id.');
  }
  const cwd = options.cwd ?? paths.resolve('.');
  const workspaceRoot = resolveWorkspaceRoot({ startPath: cwd, env, fs: options.fs }, paths);
  const crypto = options.crypto ?? boundOwnerHost;
  if (!crypto) {
    throw new Error('resolveOwnerId requires HostCrypto to be provided or bound from composition.');
  }
  const hash = crypto.sha256Hex(`${workspaceRoot}:${cwd}`).slice(0, 12);
  return `cli-${hash}`;
}

/** Minimal shape needed to decide whether the ambient caller may use a page. */
export interface OwnedPage {
  id: string;
  ownerId?: string;
  profileName?: string;
}

function isOtherProfile(page: OwnedPage): boolean {
  const profileName = getCurrentProfileName();
  return Boolean(profileName && page.profileName && page.profileName !== profileName);
}

/**
 * Returns true when `page` belongs to an agent other than the ambient caller, or
 * to a profile other than the one the caller is bound to.
 * Permissive by design: an unowned page, or a caller running unscoped, is always
 * allowed, which keeps extension- and websocket-registered pages shared.
 */
export function isOwnedByOtherAgent(page: OwnedPage): boolean {
  const ownerId = getCurrentOwnerId();
  return Boolean(ownerId && page.ownerId && page.ownerId !== ownerId) || isOtherProfile(page);
}

/**
 * Throws when the ambient caller does not own `page`. `context` names the caller
 * for the error message, e.g. a tool name.
 */
export function assertPageOwnership(page: OwnedPage, context: string): void {
  if (isOtherProfile(page)) {
    throw new Error(
      `${context} cannot use page "${page.id}": it belongs to profile "${page.profileName}", but this session is bound to "${getCurrentProfileName()}". Launch a browser for the current profile instead.`,
    );
  }
  if (!isOwnedByOtherAgent(page)) {
    return;
  }
  throw new Error(
    `${context} cannot use page "${page.id}": it belongs to agent session "${page.ownerId}", not "${getCurrentOwnerId()}". Create your own page instead of reusing another agent's.`,
  );
}
