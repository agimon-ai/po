import { createSession, type Session } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { SessionIdentityDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import type { Path } from 'effect';

import type { PoPlatform, PoSessionStorageService } from '../../schemas/platform';
import { poHomeDirectory } from '../piSettings/core';
import { requirePath } from '../platformFiles/path';
import { sha256 } from '../runtimeIdentity';
import { prepareSessionDirectory, removeSessionDirectory, removeSessionOutputDirectory } from './sessionDirectory';

type SessionPath = Pick<Path.Path, 'basename' | 'dirname' | 'isAbsolute' | 'resolve'>;

export const PO_SESSION_TEMP_DIR = 'PO_SESSION_TEMP_DIR';
export const PO_SESSION_ARTIFACT_DIR = 'PO_SESSION_ARTIFACT_DIR';
export interface SessionTempDirectoryOptions {
  readonly path: Pick<Path.Path, 'join' | 'resolve' | 'isAbsolute'>;
  readonly sessionId: string;
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly temporaryDirectory: string;
}

/** A host-owned path, never a client-selected root or an inherited parent session path. */
export function sessionTempDirectory(options: SessionTempDirectoryOptions): string {
  if (!/^[a-zA-Z0-9_-]+$/u.test(options.sessionId)) throw new Error('Invalid temporary-file session identity.');
  const { path } = options;
  if (!path.isAbsolute(options.temporaryDirectory)) throw new Error('The host temporary directory must be absolute.');
  const namespace = sha256(
    `${options.homeDirectory}\0${poHomeDirectory(options.homeDirectory, options.environment, path)}`,
  ).slice(0, 24);
  return path.join(options.temporaryDirectory, `po-${namespace}`, 'sessions', options.sessionId);
}

// Session host and API prepare separate frozen copies of the same admitted environment.
const environmentScopes = new WeakMap<object, object>();

export function sessionEnvironmentScope(environment: object): object {
  return environmentScopes.get(environment) ?? environment;
}

/** Both the execution host and package APIs call this with their admitted session identity. */
export async function prepareSessionEnvironment(input: {
  readonly platform: PoPlatform;
  readonly sessionId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Exact path admitted by the host, never inherited from a request or parent. */
  readonly artifactDirectory?: string;
}): Promise<Readonly<Record<string, string | undefined>>> {
  const environment = { ...input.environment };
  environmentScopes.set(environment, sessionEnvironmentScope(input.environment));
  // A child must never inherit its parent's browsable directories.
  delete environment[PO_SESSION_TEMP_DIR];
  delete environment[PO_SESSION_ARTIFACT_DIR];
  if (input.artifactDirectory !== undefined) {
    environment[PO_SESSION_ARTIFACT_DIR] = checkedArtifactDirectory(
      input.artifactDirectory,
      input.sessionId,
      requirePath(input.platform.path),
    );
  }
  if (input.platform.temporaryDirectory === undefined) return Object.freeze(environment);
  const directory = sessionTempDirectory({
    path: requirePath(input.platform.path),
    sessionId: input.sessionId,
    homeDirectory: input.platform.homeDirectory,
    environment,
    temporaryDirectory: input.platform.temporaryDirectory,
  });
  // ponytail: resumption uses the same host temp base; pinning across host temp changes needs durable session metadata.
  const preparedDirectory = await prepareSessionDirectory(input.platform, directory);
  environment[PO_SESSION_TEMP_DIR] = preparedDirectory;
  return Object.freeze(environment);
}

export interface PoSessionFileDirectories {
  readonly agentDirectory: string;
  readonly temporaryDirectory?: string;
  readonly artifactDirectory?: string;
}

function isAbsoluteDirectory(directory: unknown, path: SessionPath): directory is string {
  return (
    typeof directory === 'string' &&
    !directory.includes('\0') &&
    path.isAbsolute(directory) &&
    path.resolve(directory) === directory
  );
}

function checkedArtifactDirectory(directory: unknown, sessionId: string, path: SessionPath): string {
  if (!isAbsoluteDirectory(directory, path) || path.basename(directory) !== sessionId)
    throw new Error('Invalid session artifact directory.');
  return directory;
}

function checkedDirectories(value: unknown, sessionId: string, path: SessionPath): PoSessionFileDirectories {
  if (!value || typeof value !== 'object') throw new Error('Invalid saved session output directories.');
  const files = value as Record<string, unknown>;
  if (!isAbsoluteDirectory(files.agentDirectory, path)) throw new Error('Invalid saved session agent directory.');
  if (files.temporaryDirectory !== undefined) {
    const directory = files.temporaryDirectory;
    if (
      !isAbsoluteDirectory(directory, path) ||
      path.basename(directory) !== sessionId ||
      path.basename(path.dirname(directory)) !== 'sessions' ||
      !/^po-[a-f0-9]{24}$/u.test(path.basename(path.dirname(path.dirname(directory))))
    )
      throw new Error('Invalid saved session temporary directory.');
  }
  return {
    agentDirectory: files.agentDirectory,
    ...(files.temporaryDirectory === undefined ? {} : { temporaryDirectory: files.temporaryDirectory as string }),
    ...(files.artifactDirectory === undefined
      ? {}
      : { artifactDirectory: checkedArtifactDirectory(files.artifactDirectory, sessionId, path) }),
  };
}

/** What a stored session recorded about itself: who started it and where it wrote output. */
export interface PoStoredSessionOrigin {
  readonly parentSessionId?: string;
  readonly directories?: PoSessionFileDirectories;
}

/** Read and validate the origin without taking ownership of the open session. */
export async function readStoredSessionOriginFromSession(
  session: Pick<Session, 'snapshot'>,
  sessionId: string,
  path: SessionPath,
): Promise<PoStoredSessionOrigin> {
  if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId)) throw new Error('Invalid session output identity.');
  const identity = await session.snapshot(SessionIdentityDoc, BACKGROUND_CONTEXT);
  if (identity?.id !== sessionId) throw new Error('Saved output does not belong to this session.');
  const origin = identity.parentSessionId ? { parentSessionId: identity.parentSessionId } : {};
  const metadata = await session.snapshot(SessionMetadataDoc, BACKGROUND_CONTEXT);
  if (!metadata?.execution) return origin;
  const execution: unknown = JSON.parse(metadata.execution);
  if (!execution || typeof execution !== 'object' || !('files' in execution) || execution.files === undefined)
    return origin;
  return { ...origin, directories: checkedDirectories(execution.files, sessionId, path) };
}

/** Narrow server-written metadata, without exposing a session's environment or accepting request roots. */
export async function readStoredSessionOrigin(
  sessions: PoSessionStorageService,
  sessionId: string,
  path: SessionPath,
): Promise<PoStoredSessionOrigin> {
  if (!/^[a-zA-Z0-9_-]+$/u.test(sessionId)) throw new Error('Invalid session output identity.');
  const storage = await sessions.openReadOnly(sessionId, BACKGROUND_CONTEXT);
  const session = createSession(storage);
  try {
    return await readStoredSessionOriginFromSession(session, sessionId, path);
  } finally {
    await session.close(BACKGROUND_CONTEXT);
  }
}

/** Narrow server-written output metadata, without exposing a session's environment or accepting request roots. */
export async function readSessionFileDirectories(
  sessions: PoSessionStorageService,
  sessionId: string,
  path: SessionPath,
): Promise<PoSessionFileDirectories | undefined> {
  return (await readStoredSessionOrigin(sessions, sessionId, path)).directories;
}

/** Explicit session removal only. Ordinary close, release and host shutdown preserve output. */
export async function removeSessionFiles(input: {
  readonly platform: PoPlatform;
  readonly sessionId: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Default session artifact directory selected by the composition root, never by a request. */
  readonly artifactDirectory: string;
  /** Previously stored roots, read by the host from the session's own durable metadata. */
  readonly directories?: PoSessionFileDirectories;
}): Promise<void> {
  if (!/^[a-zA-Z0-9_-]+$/u.test(input.sessionId)) throw new Error('Invalid session output cleanup identity.');
  const path = requirePath(input.platform.path);
  const directories =
    input.directories === undefined ? undefined : checkedDirectories(input.directories, input.sessionId, path);
  const artifactDirectory = checkedArtifactDirectory(
    directories?.artifactDirectory ?? input.artifactDirectory,
    input.sessionId,
    path,
  );
  const removals = [
    removeSessionOutputDirectory(input.platform, artifactDirectory, directories?.artifactDirectory !== undefined),
  ];
  const temporaryDirectory =
    directories?.temporaryDirectory ??
    (input.platform.temporaryDirectory === undefined
      ? undefined
      : sessionTempDirectory({
          path,
          sessionId: input.sessionId,
          homeDirectory: input.platform.homeDirectory,
          environment: input.environment,
          temporaryDirectory: input.platform.temporaryDirectory,
        }));
  if (temporaryDirectory !== undefined) {
    const originalBase = path.dirname(path.dirname(path.dirname(temporaryDirectory)));
    removals.push(removeSessionDirectory({ ...input.platform, temporaryDirectory: originalBase }, temporaryDirectory));
  }
  const results = await Promise.allSettled(removals);
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);
  if (failures.length > 0) throw new AggregateError(failures, `Session '${input.sessionId}' output cleanup failed`);
}
