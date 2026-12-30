import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import {
  PoProtocolError,
  transcriptPageQuery,
  type ActivityRunPage,
  type ActivityRunRequest,
  type GroupedTranscriptPage,
  type GroupedTranscriptPageRequest,
  type TranscriptItemsPage,
  type TranscriptItemsRequest,
  type TranscriptPage,
  type TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import {
  PO_CLOUD_HOST_ID,
  pluginApiUrl,
  sessionApiPath,
  type LaunchProfileCatalog,
  type LaunchSelection,
  type SessionGroupBulkResult,
  type WebTemplateRailWorkspaceDiscovery,
} from '@agimon-ai/po-core/web';
// The `/text` subpath keeps po-native's bundle free of the web-only root barrel (pdfjs breaks Hermes).
import { parseProfileCatalog } from '@agimon-ai/po-web-components/text';
import { browserTransportForHost, browserTransport, fetchWithStepUp } from '@agimon-ai/po-web-security/browser';

import {
  DIRECTORIES_API_ROUTE,
  DIRECTORY_CHILDREN_API_ROUTE,
  PO_FOLDERS_API_ROUTE,
  WORKSPACES_API_ROUTE,
  type DirectoryListing,
  type PiSessionHistoryItem,
  type RemovedSessionItem,
  type SessionSummary,
  type WorkspaceSummary,
} from '../../types/hub';
import type { RpcImage } from './commands';
import {
  defaultHostId,
  mutationAddress,
  splitHostId,
  assertMutationCurrent,
  captureMutationTarget,
  validateMutationPath,
  type MutationTarget,
  type TrustedMutationEpoch,
} from './hostIdentity';
import { hubMutationState } from './hubMutationState';
import { parseSessionGroupBulkResponse, parseStrictHostSessions, parseStrictHostWorkspaces } from './sessionGroupBulk';
import { asWorkspace } from './workspaceSummary';

const WORKSPACE_COORDINATION_ROUTE = '/api/workspace-coordination';
export type WorkspaceCoordinationRead =
  | { coverage: 'live'; coordination: WorkspaceCoordination }
  | { coverage: 'unsupported' | 'denied' | 'offline' | 'error' };

export async function getWorkspaceCoordination(
  hostId: string | undefined,
  signal: AbortSignal,
): Promise<WorkspaceCoordinationRead> {
  const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
  try {
    const response = await transport.fetch(WORKSPACE_COORDINATION_ROUTE, { cache: 'no-store', signal });
    if (response.status === 403 || response.status === 401) return { coverage: 'denied' };
    if (response.status === 501) return { coverage: 'unsupported' };
    if (!response.ok) return { coverage: 'error' };
    const coordination = (await response.json()) as WorkspaceCoordination;
    if (!coordination?.homeSeat || !Array.isArray(coordination.workspaces) || !Array.isArray(coordination.reviews))
      return { coverage: 'error' };
    return { coverage: 'live', coordination };
  } catch (error) {
    signal.throwIfAborted();
    return { coverage: error instanceof SyntaxError ? 'error' : 'offline' };
  }
}

export async function setWorkspaceCoordination(
  hostId: string | undefined,
  workspaceId: string,
  reviewToken: string,
  coordination: { members: string[] } | null,
  signal: AbortSignal,
): Promise<{ ok: true } | { status: number; error: string }> {
  return patchWorkspaceWithToken(hostId, workspaceId, reviewToken, { coordination }, signal);
}

export async function setWorkspaceDecisionBoundary(
  hostId: string | undefined,
  workspaceId: string,
  reviewToken: string,
  decisionBoundary: string | null,
  signal: AbortSignal,
): Promise<{ ok: true } | { status: number; error: string }> {
  return patchWorkspaceWithToken(hostId, workspaceId, reviewToken, { decisionBoundary }, signal);
}

export async function setWorkspaceDelegationAuthority(
  hostId: string | undefined,
  workspaceId: string,
  reviewToken: string,
  delegationAuthorityWorkspaceId: string | null,
  signal: AbortSignal,
): Promise<{ ok: true } | { status: number; error: string }> {
  return patchWorkspaceWithToken(hostId, workspaceId, reviewToken, { delegationAuthorityWorkspaceId }, signal);
}

async function patchWorkspaceWithToken(
  hostId: string | undefined,
  workspaceId: string,
  reviewToken: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ ok: true } | { status: number; error: string }> {
  // Tokens on the wire already include their quotes; never invent or normalize a precondition.
  if (!/^"[A-Za-z0-9_-]+"$/u.test(reviewToken) || splitHostId(workspaceId) !== undefined)
    return { status: 412, error: 'Refresh the chart before submitting.' };
  const response = await hubWrite(
    `${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': reviewToken },
      body: JSON.stringify(payload),
      signal,
    },
    hostId,
  );
  assertWriteCurrent(response);
  if (response.ok) return { ok: true };
  const body: unknown = response.body;
  return {
    status: response.status,
    error: isRecord(body) && typeof body.error === 'string' ? body.error : `The host answered ${response.status}.`,
  };
}

export type CreateSessionResult =
  | { sessionId: string; session?: SessionSummary; workspace?: WorkspaceSummary }
  | { error: string };
export type WorkspaceResult = { workspace: WorkspaceSummary } | { error: string };
export type WorkspacesResult = { workspaces: WorkspaceSummary[] } | { error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lists one server folder's visible child directories for the workspace folder browser. */
export async function listDirectory(folder?: string): Promise<DirectoryListing | { error: string }> {
  try {
    const query = folder === undefined ? '' : `?path=${encodeURIComponent(folder)}`;
    const response = await browserTransport.fetch(`${DIRECTORY_CHILDREN_API_ROUTE}${query}`);
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok && isRecord(body) && typeof body.path === 'string' && Array.isArray(body.directories)) {
      return {
        path: body.path,
        ...(typeof body.parent === 'string' ? { parent: body.parent } : {}),
        directories: body.directories.filter((entry): entry is string => typeof entry === 'string'),
      };
    }
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** A 404 is an older server; malformed config and transport failures are not manual fallback. */
export async function discoverWorkspaces(path: string): Promise<WebTemplateRailWorkspaceDiscovery> {
  try {
    const response = await browserTransport.fetch(`/api/directories/workspaces?path=${encodeURIComponent(path)}`);
    if (response.status === 404) return { unsupported: true };
    const body: unknown = await response.json().catch(() => undefined);
    if (
      response.ok &&
      isRecord(body) &&
      typeof body.root === 'string' &&
      Array.isArray(body.declarations) &&
      body.declarations.every(
        (entry) =>
          isRecord(entry) &&
          typeof entry.name === 'string' &&
          (entry.instructions === undefined || typeof entry.instructions === 'string') &&
          (entry.workspaceId === undefined || typeof entry.workspaceId === 'string'),
      )
    ) {
      return {
        root: body.root,
        declarations: body.declarations.map((entry) => ({
          name: entry.name as string,
          ...(typeof entry.instructions === 'string' ? { instructions: entry.instructions } : {}),
          ...(typeof entry.workspaceId === 'string' ? { workspaceId: entry.workspaceId } : {}),
        })),
      };
    }
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

export async function listWorkspaces(signal?: AbortSignal, hostId?: string): Promise<WorkspacesResult> {
  try {
    const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
    const response = await transport.fetch(WORKSPACES_API_ROUTE, signal === undefined ? undefined : { signal });
    const body: unknown = await response.json().catch(() => undefined);
    if (response.ok && isRecord(body) && Array.isArray(body.workspaces)) {
      return {
        workspaces: body.workspaces.map(asWorkspace).filter((entry): entry is WorkspaceSummary => entry !== undefined),
      };
    }
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** Every live and dormant session of these workspaces, over HTTP; one failed workspace fails the whole list. */
export async function listSessions(
  workspaceIds: readonly string[],
  signal?: AbortSignal,
  hostId?: string,
): Promise<{ sessions: unknown[] } | { error: string }> {
  try {
    const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
    const lists = await Promise.all(
      workspaceIds.map(async (workspaceId) => {
        const response = await transport.fetch(
          `${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}/sessions`,
          signal === undefined ? undefined : { signal },
        );
        const body: unknown = await response.json().catch(() => undefined);
        if (response.ok && isRecord(body) && Array.isArray(body.sessions)) return body.sessions as unknown[];
        throw new Error(
          isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
        );
      }),
    );
    return { sessions: lists.flat() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'The cockpit hub is unreachable.' };
  }
}

/**
 * Fetches and strictly validates every workspace and session summary for one host.
 * Any failed request or malformed record fails the whole snapshot so stores never drop valid rows.
 */
export async function fetchHostSessionSnapshot(
  hostId?: string,
  signal?: AbortSignal,
): Promise<{ workspaces: WorkspaceSummary[]; sessions: SessionSummary[] } | { error: string }> {
  const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
  const init = signal === undefined ? undefined : { signal };
  try {
    const wsResponse = await transport.fetch(WORKSPACES_API_ROUTE, init);
    const wsBody: unknown = await wsResponse.json().catch(() => undefined);
    if (!wsResponse.ok) {
      return {
        error:
          isRecord(wsBody) && typeof wsBody.error === 'string'
            ? wsBody.error
            : `The hub answered ${String(wsResponse.status)}.`,
      };
    }
    const workspaces = parseStrictHostWorkspaces(wsBody);
    if (workspaces === undefined) {
      return { error: 'The host returned an invalid workspace snapshot.' };
    }
    const lists = await Promise.all(
      workspaces.map(async (workspace) => {
        const response = await transport.fetch(
          `${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspace.id)}/sessions`,
          init,
        );
        const body: unknown = await response.json().catch(() => undefined);
        if (!response.ok) {
          throw new Error(
            isRecord(body) && typeof body.error === 'string'
              ? body.error
              : `The hub answered ${String(response.status)}.`,
          );
        }
        const parsed = parseStrictHostSessions(body);
        if (parsed === undefined) {
          throw new Error('The host returned an invalid session snapshot.');
        }
        return parsed;
      }),
    );
    return { workspaces, sessions: lists.flat() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'The cockpit hub is unreachable.' };
  }
}
/**
 * Admits a server-side repository root without starting a session. A name alone
 * asks the server to create the workspace in its default folder.
 */
export async function admitWorkspace(
  input: {
    root?: string;
    name?: string;
    declaration?: string;
    instructions?: string;
  },
  hostId?: string,
): Promise<WorkspaceResult> {
  try {
    const response = await hubWrite(
      WORKSPACES_API_ROUTE,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
      hostId,
    );
    assertWriteCurrent(response);
    const body: unknown = response.body;
    const workspace = isRecord(body) ? asWorkspace(body.workspace) : undefined;
    if (response.ok && workspace !== undefined) return { workspace };
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** Loads current REST metadata, including HTTP-only workspace instructions. */
export async function getWorkspace(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceResult> {
  try {
    const response = await browserTransport.fetch(
      `${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}`,
      signal === undefined ? undefined : { signal },
    );
    const body: unknown = await response.json().catch(() => undefined);
    const workspace = isRecord(body) ? asWorkspace(body.workspace) : undefined;
    if (response.ok && workspace !== undefined)
      return { workspace: { ...workspace, instructions: workspace.instructions ?? '' } };
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** Saves HTTP-only instructions through the existing settings step-up gate. Empty clears them. */
export async function setWorkspaceInstructions(workspaceId: string, instructions: string): Promise<WorkspaceResult> {
  try {
    const response = await hubWrite(`${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instructions }),
    });
    assertWriteCurrent(response);
    const body: unknown = response.body;
    const workspace = isRecord(body) ? asWorkspace(body.workspace) : undefined;
    if (response.ok && workspace !== undefined)
      return { workspace: { ...workspace, instructions: workspace.instructions ?? '' } };
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** The sandbox provider id a workspace's new sessions run in; null runs them on this host. */
export type WorkspaceSandboxRequest = string | null;

/** One registered sandbox backend as `GET /api/sandboxes` reports it. */
export interface SandboxProviderSummary {
  id: string;
  label?: string;
  priority?: number;
  available: boolean;
  pending?: boolean;
  reason?: string;
}

export interface SandboxProviders {
  providers: SandboxProviderSummary[];
  defaultId?: string;
}

const SANDBOXES_ROUTE = '/api/sandboxes';

/** The host's sandbox backends, by priority. Undefined when the host lists none or cannot be read. */
export async function fetchSandboxes(): Promise<SandboxProviders | undefined> {
  try {
    const response = await browserTransport.fetch(SANDBOXES_ROUTE, { cache: 'no-store' });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.providers)) return undefined;
    const providers = body.providers.filter(
      (entry): entry is SandboxProviderSummary =>
        isRecord(entry) && typeof entry.id === 'string' && typeof entry.available === 'boolean',
    );
    return typeof body.defaultId === 'string' ? { providers, defaultId: body.defaultId } : { providers };
  } catch {
    return undefined;
  }
}

/**
 * Turns a sandbox on or off for one workspace. Behind the settings step-up
 * gate: it changes where this machine runs a workspace's agents, so a remote
 * caller proves itself first. A 409 is the host refusing, with its reason.
 */
export async function setWorkspaceSandbox(
  workspaceId: string,
  sandbox: WorkspaceSandboxRequest,
): Promise<WorkspaceResult> {
  try {
    const response = await hubWrite(`${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandbox }),
    });
    assertWriteCurrent(response);
    const body: unknown = response.body;
    const workspace = isRecord(body) ? asWorkspace(body.workspace) : undefined;
    if (response.ok && workspace !== undefined) return { workspace };
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

export const WORKSPACE_COORDINATION_REMOVAL_BLOCK =
  'Clear this workspace’s repository coordination approval before removing it.';

export type RemoveWorkspaceResult = { ok: true } | { error: string };

/** Removes a workspace and its sessions from Po without touching its project files on disk. */
export async function removeWorkspace(workspaceId: string): Promise<RemoveWorkspaceResult> {
  try {
    const response = await hubWrite(
      `${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}?removeSessions=true`,
      {
        method: 'DELETE',
      },
      undefined,
      false,
    );
    assertWriteCurrent(response);
    if (response.ok) return { ok: true };
    const body: unknown = response.body;
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/**
 * The create request body. The launcher's profile choice travels only when one was made: leaving it out
 * lets the workspace default apply, a name pins that profile, and null starts with no profile at all.
 */
function createRequestBody(input: { name?: string; selection?: LaunchSelection; bot?: true }): string {
  return JSON.stringify({
    name: input.name,
    ...(input.selection === undefined ? {} : { selection: input.selection }),
    ...(input.bot === undefined ? {} : { bot: true }),
  });
}

function matchesWorkspaceSession(value: unknown, workspaceId: string, sessionId: string): value is SessionSummary {
  return (
    isRecord(value) &&
    value.id === sessionId &&
    value.workspaceId === (splitHostId(workspaceId)?.localId ?? workspaceId)
  );
}

/** Starts a session in an already admitted workspace. */
export async function createWorkspaceSession(
  workspaceId: string,
  input: { name?: string; selection?: LaunchSelection; bot?: true } = {},
): Promise<CreateSessionResult> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(`/api/workspaces/${encodeURIComponent(workspaceId)}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: createRequestBody(input),
    });
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  const body: unknown = response.body;
  if (!response.ok || !isRecord(body) || typeof body.sessionId !== 'string' || !body.sessionId) {
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  }
  const sessionId = body.sessionId;
  if (matchesWorkspaceSession(body.session, workspaceId, sessionId)) return { sessionId, session: body.session };
  try {
    if (!response.current() || splitHostId(sessionId)) return { error: 'The host changed.' };
    const detail = await response.transport.fetch(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
    );
    const session: unknown = await detail.json().catch(() => undefined);
    if (!response.current()) return { error: 'The host changed.' };
    if (detail.ok && matchesWorkspaceSession(session, workspaceId, sessionId)) return { sessionId, session };
  } catch {
    // The socket can still deliver the summary; this read only closes a missed-event race.
  }
  return response.current() ? { sessionId } : { error: 'The host changed.' };
}

/** Starts a plain session with its own host-owned folder, without admitting a user workspace. */
export async function createGeneralSessionRequest(
  input: { name?: string; selection?: LaunchSelection; bot?: true } = {},
  hostId?: string,
): Promise<CreateSessionResult> {
  try {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: createRequestBody(input),
    };
    // ponytail: Explicit-host step-up is refused until passkey ceremonies support host-bound routing.
    const response = await hubWrite('/api/sessions', init, hostId, hostId === undefined);
    assertWriteCurrent(response);
    const body: unknown = response.body;
    if (!response.ok || !isRecord(body) || typeof body.sessionId !== 'string' || body.sessionId === '') {
      return {
        error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
      };
    }
    const workspace = asWorkspace(body.workspace);
    const session = isRecord(body.session) && body.session.id === body.sessionId ? body.session : undefined;
    return {
      sessionId: body.sessionId,
      ...(workspace === undefined ? {} : { workspace }),
      ...(session === undefined ? {} : { session: session as unknown as SessionSummary }),
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

export type EnsureHomeCoordinatorResult = { sessionId: string; created: boolean } | { error: string };

/**
 * Finds, revives or creates the home coordinator with this persona, and gives every existing workspace its own
 * coordinator. Safe to call again: an existing home coordinator answers `created: false`.
 */
export async function ensureHomeCoordinator(input: {
  profile: string;
  model?: string;
  name: string;
}): Promise<EnsureHomeCoordinatorResult> {
  try {
    const response = await hubWrite('/api/coordinators/home', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profile: input.profile,
        name: input.name,
        ...(input.model === undefined ? {} : { model: input.model }),
      }),
    });
    assertWriteCurrent(response);
    // Hosted Cloud has no home coordinator route. Its first Po is a regular session with the chosen profile.
    if (response.status === 404) {
      const session = await createGeneralSessionRequest({ name: input.name, selection: { profile: input.profile } });
      assertWriteCurrent(response);
      return 'sessionId' in session ? { sessionId: session.sessionId, created: true } : session;
    }
    const body: unknown = response.body;
    if (!response.ok || !isRecord(body) || typeof body.sessionId !== 'string' || typeof body.created !== 'boolean')
      return {
        error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
      };
    return { sessionId: body.sessionId, created: body.created };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

export type AddCoordinatorResult = EnsureHomeCoordinatorResult | { profileRequired: true; error: string };

/** Create directly with the host's persona, or retry with a request-local choice. */
export async function addCoordinator(
  workspaceId?: string,
  hostId?: string,
  profile?: string,
  bot?: true,
): Promise<AddCoordinatorResult> {
  try {
    const owner = workspaceId === undefined ? undefined : splitHostId(workspaceId);
    if (owner && hostId !== undefined && owner.hostId !== hostId)
      return { error: 'The workspace belongs to another computer.' };
    const target = owner?.hostId ?? hostId;
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(workspaceId === undefined ? {} : { workspaceId: owner?.localId ?? workspaceId }),
        ...(profile === undefined ? {} : { profile }),
        ...(bot === undefined ? {} : { bot: true }),
      }),
    };
    const response = await hubWrite('/api/coordinators', init, target, target === undefined);
    assertWriteCurrent(response);
    const body: unknown = response.body;
    if (response.status === 422 && isRecord(body) && body.profileRequired === true && typeof body.error === 'string')
      return { profileRequired: true, error: body.error };
    if (!response.ok || !isRecord(body) || typeof body.sessionId !== 'string' || typeof body.created !== 'boolean')
      return {
        error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
      };
    return { sessionId: body.sessionId, created: body.created };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

export type SetSessionRoleResult = { ok: true } | { error: string };

/**
 * Promotes a session to its workspace's coordinator, demoting any other, or demotes it. Live sessions restart to take
 * the role. Step-up gated because promoting a dormant session revives it.
 */
export async function setSessionRole(
  sessionId: string,
  coordinator: boolean,
  expectedCoordinatorSessionIds?: readonly string[],
  assistant?: boolean,
): Promise<SetSessionRoleResult> {
  const host = splitHostId(sessionId)?.hostId;
  try {
    const response = await hubWrite(
      `${sessionApiPath(sessionId)}/role`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ coordinator, expectedCoordinatorSessionIds, assistant }),
      },
      host,
    );
    assertWriteCurrent(response);
    if (response.ok) return { ok: true };
    const body: unknown = response.body;
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}
export interface CreateProfileInput {
  alias: string;
  displayName: string;
  preset: 'focused' | 'friendly' | 'creative' | 'persuasive';
}

/** Save on the coordinator's captured computer, without changing its default profile. */
export async function createProfile(
  input: CreateProfileInput,
  hostId?: string,
): Promise<{ name: string } | { error: string }> {
  try {
    const path = pluginApiUrl({ scope: 'host' }, 'profile', '/profiles');
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    };
    const response = await (hostId === undefined
      ? fetchWithStepUp(path, init)
      : browserTransportForHost(hostId).fetch(path, init));
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok || !isRecord(body) || typeof body.name !== 'string' || body.name !== input.alias) {
      return {
        error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
      };
    }
    return { name: body.name };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

const UNAVAILABLE_LAUNCH_PROFILES: LaunchProfileCatalog = { profiles: [], readiness: 'unavailable' };

/** A fresh catalog for this exact workspace or Home host. Failures stay explicit and never switch hosts. */
export async function listLaunchProfiles(
  workspaceId?: string,
  signal?: AbortSignal,
  hostId?: string,
): Promise<LaunchProfileCatalog> {
  try {
    const owner = workspaceId === undefined ? undefined : splitHostId(workspaceId);
    if (owner && hostId !== undefined && owner.hostId !== hostId) return UNAVAILABLE_LAUNCH_PROFILES;
    const target = owner?.hostId ?? hostId;
    const path = pluginApiUrl(
      workspaceId === undefined
        ? { scope: 'host' }
        : { scope: 'workspace', workspaceId: owner?.localId ?? workspaceId },
      'profile',
      '/launch-profiles',
    );
    const init = { cache: 'no-store' as const, ...(signal === undefined ? {} : { signal }) };
    const response = await (target === undefined
      ? fetchWithStepUp(path, init)
      : browserTransportForHost(target).fetch(path, init));
    if (!response.ok) return UNAVAILABLE_LAUNCH_PROFILES;
    return parseProfileCatalog(await response.json().catch(() => undefined)) ?? UNAVAILABLE_LAUNCH_PROFILES;
  } catch {
    return UNAVAILABLE_LAUNCH_PROFILES;
  }
}

/** Compatibility flow for callers that have not admitted a workspace yet. */
export async function createSession(input: { cwd: string; name?: string }): Promise<CreateSessionResult> {
  const hostId = defaultHostId();
  const epoch = () => hubMutationState().hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0;
  const before = epoch();
  const admission = await admitWorkspace({ root: input.cwd });
  if ('error' in admission) return admission;
  if (before !== epoch() || hostId !== defaultHostId() || splitHostId(admission.workspace.id))
    return { error: 'The host changed.' };
  return createWorkspaceSession(admission.workspace.id, { name: input.name });
}

export type StopSessionResult = { ok: true } | { error: string };

/** Asks the hub to stop a session's server; the rail card leaves once the server withdraws its record. */
export async function stopSession(sessionId: string): Promise<StopSessionResult> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      `${sessionApiPath(sessionId)}`,
      {
        method: 'DELETE',
      },
      undefined,
      false,
    );
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  if (response.ok) return { ok: true };
  const body = response.body;
  const error = isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
  return { error };
}

export type RestartSessionResult = { ok: true } | { error: string };

/**
 * Asks the hub to replace a session's server, keeping its id.
 *
 * A running server reads the composition once. Restart syncs workspace changes
 * before reopening the session, so changed extensions and APIs take effect.
 */
export async function restartSession(sessionId: string): Promise<RestartSessionResult> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      `${sessionApiPath(sessionId)}/restart`,
      {
        method: 'POST',
      },
      undefined,
      false,
    );
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  if (response.ok) return { ok: true };
  const body = response.body;
  const error = isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
  return { error };
}

/** Same-host only: the URL carries ownership, the destination body carries a local workspace id. */
export async function moveSession(sessionId: string, workspaceId: string): Promise<RestartSessionResult> {
  if (splitHostId(sessionId)?.hostId !== splitHostId(workspaceId)?.hostId)
    return { error: 'Choose a workspace on the same computer.' };
  try {
    const response = await hubWrite(
      `${sessionApiPath(sessionId)}/move`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: splitHostId(workspaceId)?.localId ?? workspaceId }),
      },
      undefined,
      false,
    );
    assertWriteCurrent(response);
    if (response.ok) return { ok: true };
    const body: unknown = response.body;
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

export type ReviveSessionResult = { ok: true } | { deferred: true } | { error: string; status?: number };

export type SessionRecoveryKind = 'profile' | 'preset' | 'domain' | 'mode' | 'model';

export interface SessionRecoveryChange {
  kind: SessionRecoveryKind;
  missing: string;
  replacement: string | null;
}

export interface SessionRecoveryBlocker {
  kind: SessionRecoveryKind;
  missing: string;
  choices: string[];
  allowNone: boolean;
}

export type CheckSessionRecoveryResult = { blockers: SessionRecoveryBlocker[] } | { error: string };

const SESSION_RECOVERY_KINDS: ReadonlySet<string> = new Set(['profile', 'preset', 'domain', 'mode', 'model']);

function isSessionRecoveryKind(value: unknown): value is SessionRecoveryKind {
  return typeof value === 'string' && SESSION_RECOVERY_KINDS.has(value);
}

function parseRecoveryChanges(value: unknown): SessionRecoveryChange[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const changes: SessionRecoveryChange[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    const keys = Object.keys(item);
    if (keys.length !== 3 || !keys.every((key) => key === 'kind' || key === 'missing' || key === 'replacement')) {
      return undefined;
    }
    if (!isSessionRecoveryKind(item.kind)) return undefined;
    if (typeof item.missing !== 'string' || item.missing.trim().length === 0) return undefined;
    if (item.replacement !== null && (typeof item.replacement !== 'string' || item.replacement.trim().length === 0)) {
      return undefined;
    }
    changes.push({ kind: item.kind, missing: item.missing, replacement: item.replacement });
  }
  return changes;
}

function parseRecoveryBlockers(value: unknown): SessionRecoveryBlocker[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.blockers)) return undefined;
  const blockers: SessionRecoveryBlocker[] = [];
  for (const item of value.blockers) {
    if (!isRecord(item)) return undefined;
    if (!isSessionRecoveryKind(item.kind)) return undefined;
    if (typeof item.missing !== 'string' || item.missing.length === 0) return undefined;
    if (!Array.isArray(item.choices) || item.choices.some((choice) => typeof choice !== 'string')) return undefined;
    if (typeof item.allowNone !== 'boolean') return undefined;
    blockers.push({
      kind: item.kind,
      missing: item.missing,
      choices: [...item.choices],
      allowNone: item.allowNone,
    });
  }
  return blockers;
}

export class UncertainPrompt extends Error {
  constructor() {
    super('Delivery uncertain. Check the conversation before resending.');
  }
}
function receipt(body: unknown) {
  return isRecord(body) && body.ok === true && typeof body.receiptId === 'string' && body.receiptId.trim()
    ? { receiptId: body.receiptId }
    : undefined;
}
export async function lookupSavedPrompt(sessionId: string, clientRequestId: string) {
  if (!clientRequestId || clientRequestId === '.' || clientRequestId === '..') throw new UncertainPrompt();
  const response = await browserTransport.fetch(
    sessionApiPath(sessionId) + '/receipts/' + encodeURIComponent(clientRequestId),
    { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(15000) },
  );
  if (response.status === 404) return null;
  const result = response.status === 200 && receipt(await response.json());
  if (!result) throw new UncertainPrompt();
  return result;
}

/** Send once. A missing acknowledgement is not permission to replay over the protocol. */
export async function submitSavedPrompt(
  sessionId: string,
  prompt: { message: string; clientRequestId: string; images?: RpcImage[] },
  current: () => boolean,
): Promise<{ receiptId: string }> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      `${sessionApiPath(sessionId)}/submit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify(prompt),
      },
      undefined,
      true,
      current,
    );
    assertWriteCurrent(response);
  } catch {
    throw new UncertainPrompt();
  }
  const body = response.body;
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408 &&
    isRecord(body) &&
    typeof body.error === 'string'
  )
    throw new Error(body.error);
  const result = response.ok && receipt(body);
  if (!result) throw new UncertainPrompt();
  return result;
}

/**
 * Asks the hub to reopen a recorded session it has not started yet.
 *
 * Step-up gated like creating one, because it is the same act: an agent begins
 * running in a directory. The card turns live when the resulting upsert lands.
 */
export async function reviveSession(sessionId: string, options?: { silent?: boolean }): Promise<ReviveSessionResult> {
  let response: HubWriteResult;
  try {
    const path = `${sessionApiPath(sessionId)}/revive`;
    response = await hubWrite(
      path,
      options?.silent
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ automatic: true }) }
        : { method: 'POST' },
      undefined,
      !options?.silent,
    );
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  if (response.ok) return { ok: true };
  const body = response.body;
  // Opening a conversation must never begin a passkey ceremony. Manual Wake can request one.
  if (options?.silent && response.status === 401 && isRecord(body) && typeof body.action === 'string')
    return { deferred: true };
  const error = isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
  return { error, status: response.status };
}

/**
 * Inspects a dormant session for missing dependencies without waking it.
 * Uses the dedicated `/recovery` route so older hosts answer 404/405 instead of reviving.
 */
export async function checkSessionRecovery(sessionId: string): Promise<CheckSessionRecoveryResult> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      `${sessionApiPath(sessionId)}/recovery`,
      {
        method: 'GET',
      },
      undefined,
      false,
    );
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  const body: unknown = response.body;
  if (!response.ok) {
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  }
  const blockers = parseRecoveryBlockers(body);
  if (blockers === undefined) {
    return { error: 'The hub returned an invalid recovery check response.' };
  }
  return { blockers };
}

/**
 * Applies approved replacement choices for missing dependencies and revives the dormant session.
 * Uses the dedicated `/recovery` route and step-up gating like manual revive.
 */
export async function applySessionRecovery(
  sessionId: string,
  changes: readonly SessionRecoveryChange[],
): Promise<ReviveSessionResult> {
  const parsedChanges = parseRecoveryChanges(changes);
  if (parsedChanges === undefined) {
    return { error: 'Invalid recovery changes.' };
  }
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      `${sessionApiPath(sessionId)}/recovery`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'apply', changes: parsedChanges }),
      },
      undefined,
      true,
    );
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  if (response.ok) return { ok: true };
  const body: unknown = response.body;
  const error = isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
  return { error };
}

export type SessionGroupsResult = { ok: true } | { error: string };

async function groupsRequest(path: string, init: RequestInit, hostId?: string): Promise<SessionGroupsResult> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      path,
      {
        ...init,
        ...(init.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' } }),
      },
      hostId,
      false,
    );
    assertWriteCurrent(response);
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
  if (response.ok) return { ok: true };
  const body: unknown = response.body;
  return {
    error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
  };
}

async function groupsBulkRequest(path: string, init: RequestInit, hostId?: string): Promise<SessionGroupBulkResult> {
  let response: HubWriteResult;
  try {
    response = await hubWrite(
      path,
      {
        ...init,
        ...(init.body === undefined ? {} : { headers: { 'Content-Type': 'application/json' } }),
      },
      hostId,
      false,
    );
    assertWriteCurrent(response);
  } catch {
    return parseSessionGroupBulkResponse({
      ok: false,
      status: 0,
      body: undefined,
      unreachableMessage: 'The cockpit hub is unreachable.',
    });
  }
  const body: unknown = response.body;
  return parseSessionGroupBulkResponse({
    ok: response.ok,
    status: response.status,
    body,
    fallbackError: `The hub answered ${String(response.status)}.`,
  });
}

/** Replaces one session's groups, live or dormant. The rail card updates when the hub's upsert lands. */
export function setSessionGroups(sessionId: string, groups: readonly string[]): Promise<SessionGroupsResult> {
  return groupsRequest(`${sessionApiPath(sessionId)}/groups`, { method: 'PUT', body: JSON.stringify({ groups }) });
}

/** Renames a group on every writable session on one host. */
export function renameSessionGroup(from: string, to: string, hostId?: string): Promise<SessionGroupBulkResult> {
  return groupsBulkRequest(
    `/api/session-groups/${encodeURIComponent(from)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ name: to }),
    },
    hostId,
  );
}

/** Takes a group off every writable session on one host. */
export function deleteSessionGroup(name: string, hostId?: string): Promise<SessionGroupBulkResult> {
  return groupsBulkRequest(`/api/session-groups/${encodeURIComponent(name)}`, { method: 'DELETE' }, hostId);
}
export async function readDormantTranscriptPage(
  sessionId: string,
  request: TranscriptPageRequest,
  signal?: AbortSignal,
): Promise<TranscriptPage> {
  const response = await browserTransport.fetch(
    `${sessionApiPath(sessionId)}/transcript${transcriptPageQuery(request)}`,
    signal === undefined ? {} : { signal },
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
    throw new Error(message);
  }
  if (!isRecord(body) || !Array.isArray(body.entries)) throw new Error('The saved transcript response was invalid.');
  return body as unknown as TranscriptPage;
}

export async function readDormantGroupedTranscriptPage(
  sessionId: string,
  request: GroupedTranscriptPageRequest,
  signal?: AbortSignal,
): Promise<GroupedTranscriptPage | TranscriptPage> {
  const response = await browserTransport.fetch(
    `${sessionApiPath(sessionId)}/transcript${transcriptPageQuery({ ...request, format: 'grouped-v1' })}`,
    signal === undefined ? {} : { signal },
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
    throw new Error(message);
  }
  if (isRecord(body) && Array.isArray(body.items)) return body as unknown as GroupedTranscriptPage;
  if (isRecord(body) && Array.isArray(body.entries)) return body as unknown as TranscriptPage;
  throw new Error('The saved transcript response was invalid.');
}
/**
 * Reads one turn-aligned item page of a saved session (`?format=items-v1`). A hub that predates the format
 * refuses it, which surfaces as `unsupported` so the paged reader falls back to grouped pages.
 */
export async function readDormantTranscriptItems(
  sessionId: string,
  request: TranscriptItemsRequest,
  signal?: AbortSignal,
): Promise<TranscriptItemsPage | GroupedTranscriptPage | TranscriptPage> {
  const response = await browserTransport.fetch(
    `${sessionApiPath(sessionId)}/transcript${transcriptPageQuery({ ...request, format: 'items-v1' })}`,
    signal === undefined ? {} : { signal },
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
    if (response.status === 400 && /transcript format|format=items-v1/iu.test(message))
      throw new PoProtocolError({ code: 'unsupported', message });
    throw new Error(message);
  }
  if (isRecord(body) && Array.isArray(body.items))
    return body as unknown as TranscriptItemsPage | GroupedTranscriptPage;
  if (isRecord(body) && Array.isArray(body.entries)) return body as unknown as TranscriptPage;
  throw new Error('The saved transcript response was invalid.');
}

/** Query for a saved session's activity-run page (`?format=activity-run-v1`), its gap cursor passed as `cursor`. */
export function activityRunQuery(request: ActivityRunRequest): string {
  const params = new URLSearchParams({ format: 'activity-run-v1', cursor: request.groupCursor });
  if (request.direction !== undefined) params.set('direction', request.direction);
  if (request.limit !== undefined) params.set('limit', String(request.limit));
  return `?${params.toString()}`;
}

/**
 * The omitted middle of a cut activity run in a saved session. A hub without the route (404, or 400 refusing the
 * format) answers `unsupported`, so the activity sheet keeps offering a retry.
 */
export async function readDormantActivityRun(
  sessionId: string,
  request: ActivityRunRequest,
  signal?: AbortSignal,
): Promise<ActivityRunPage> {
  const response = await browserTransport.fetch(
    `${sessionApiPath(sessionId)}/transcript${activityRunQuery(request)}`,
    signal === undefined ? {} : { signal },
  );
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`;
    if (response.status === 404 || (response.status === 400 && /transcript format/iu.test(message)))
      throw new PoProtocolError({
        code: 'unsupported',
        message: 'Saved sessions cannot load the rest of this activity yet.',
      });
    throw new Error(message);
  }
  if (isRecord(body) && Array.isArray(body.records)) return body as unknown as ActivityRunPage;
  throw new Error('The saved activity response was invalid.');
}
interface HistoryPageRequest {
  cursor?: string;
  query: string;
  signal?: AbortSignal;
}
export type SessionHistoryResult = { sessions: PiSessionHistoryItem[]; nextCursor?: string } | { error: string };

/** Lists the Pi threads saved for a live session's workspace. */
export function listSessionHistory(sessionId: string, page?: HistoryPageRequest): Promise<SessionHistoryResult> {
  return listHistoryAt(`${sessionApiPath(sessionId)}/history`, page);
}

export type ResumeSessionResult = { sessionId: string; session?: SessionSummary } | { error: string };

async function listHistoryAt(path: string, page?: HistoryPageRequest): Promise<SessionHistoryResult> {
  try {
    if (page) {
      const params = new URLSearchParams({ limit: '25' });
      if (page.cursor) params.set('cursor', page.cursor);
      if (page.query) params.set('q', page.query);
      path += '?' + params.toString();
    }
    const response = await browserTransport.fetch(path, page?.signal ? { signal: page.signal } : undefined);
    const body = (await response.json()) as unknown;
    if (response.ok && isRecord(body) && Array.isArray(body.sessions)) {
      return {
        ...(typeof body.nextCursor === 'string' && body.nextCursor && body.nextCursor !== page?.cursor
          ? { nextCursor: body.nextCursor }
          : {}),
        sessions: body.sessions.filter(
          (session): session is PiSessionHistoryItem =>
            isRecord(session) &&
            typeof session.id === 'string' &&
            (session.name === undefined || typeof session.name === 'string') &&
            typeof session.firstMessage === 'string' &&
            typeof session.createdAt === 'string' &&
            typeof session.updatedAt === 'string',
        ),
      };
    }
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** Lists saved history without requiring a live session in the workspace. */
export function listWorkspaceHistory(workspaceId: string, page?: HistoryPageRequest): Promise<SessionHistoryResult> {
  return listHistoryAt(`/api/workspaces/${encodeURIComponent(workspaceId)}/history`, page);
}

export type RemovedSessionsResult = { sessions: RemovedSessionItem[]; nextCursor?: string } | { error: string };

/** Lists a workspace's removed sessions that can still be restored, newest first. */
export async function listRemovedSessions(
  workspaceId: string,
  page?: HistoryPageRequest,
): Promise<RemovedSessionsResult> {
  const listed = await listHistoryAt(`/api/workspaces/${encodeURIComponent(workspaceId)}/removed`, page);
  if ('error' in listed) return listed;
  return {
    ...listed,
    sessions: listed.sessions.filter(
      (session): session is RemovedSessionItem =>
        typeof (session as Partial<RemovedSessionItem>).removedAt === 'string' &&
        typeof (session as Partial<RemovedSessionItem>).purgeAt === 'string',
    ),
  };
}

export type RestoreRemovedSessionResult = { ok: true } | { error: string };

/** Returns a removed session to History; it then resumes from there. */
export async function restoreRemovedSession(
  workspaceId: string,
  sessionId: string,
): Promise<RestoreRemovedSessionResult> {
  try {
    const response = await hubWrite(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/removed/${encodeURIComponent(sessionId)}/restore`,
      { method: 'POST' },
    );
    assertWriteCurrent(response);
    const body = response.body;
    if (response.ok && isRecord(body) && body.ok === true) return { ok: true };
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** Starts one saved thread without replacing another live session. */
export async function resumeWorkspaceSession(
  workspaceId: string,
  targetSessionId: string,
): Promise<ResumeSessionResult> {
  try {
    const response = await hubWrite(`/api/workspaces/${encodeURIComponent(workspaceId)}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSessionId }),
    });
    assertWriteCurrent(response);
    const body = response.body;
    if (!response.ok || !isRecord(body) || typeof body.sessionId !== 'string') {
      return {
        error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
      };
    }
    const sessionId = body.sessionId;
    try {
      if (!response.current() || splitHostId(sessionId)) return { error: 'The host changed.' };
      const detail = await response.transport.fetch(
        `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}`,
      );
      const session: unknown = await detail.json().catch(() => undefined);
      if (!response.current()) return { error: 'The host changed.' };
      if (detail.ok && isRecord(session) && session.id === sessionId) {
        return { sessionId, session: session as unknown as SessionSummary };
      }
    } catch {
      // The socket can still deliver the summary; this read only closes a missed-event race.
    }
    return response.current() ? { sessionId } : { error: 'The host changed.' };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}

/** Replaces one live card with a selected Pi thread from the same workspace. */
export async function resumeSession(sessionId: string, targetSessionId: string): Promise<ResumeSessionResult> {
  try {
    const response = await hubWrite(`${sessionApiPath(sessionId)}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSessionId }),
    });
    assertWriteCurrent(response);
    const body = response.body;
    if (response.ok && isRecord(body) && typeof body.sessionId === 'string') return { sessionId: body.sessionId };
    return {
      error: isRecord(body) && typeof body.error === 'string' ? body.error : `The hub answered ${response.status}.`,
    };
  } catch {
    return { error: 'The cockpit hub is unreachable.' };
  }
}
/** File paths under a session's cwd matching the query, for @ completion. */
export async function searchSessionFiles(sessionId: string, query: string): Promise<string[]> {
  try {
    const response = await browserTransport.fetch(
      `${sessionApiPath(sessionId)}/plugins/files/?q=${encodeURIComponent(query)}`,
    );
    if (!response.ok) return [];
    const body = (await response.json()) as { files?: unknown };
    return Array.isArray(body.files) ? body.files.filter((file): file is string => typeof file === 'string') : [];
  } catch {
    return []; // Completion is a convenience; a failed lookup just shows nothing.
  }
}

/**
 * Directories the typed path could complete to, for the new-session picker.
 * The hub lists the parent directory's children and filters them by the
 * trailing segment as a regular expression.
 */
export async function searchDirectories(query: string): Promise<string[]> {
  try {
    const response = await browserTransport.fetch(`${DIRECTORIES_API_ROUTE}?q=${encodeURIComponent(query)}`);
    if (!response.ok) return [];
    const body = (await response.json()) as { directories?: unknown };
    return Array.isArray(body.directories)
      ? body.directories.filter((directory): directory is string => typeof directory === 'string')
      : [];
  } catch {
    return []; // Suggestions are a convenience; a failed lookup just shows nothing.
  }
}

/** Folders under home that already hold Po settings; empty when the hub cannot say. */
export async function listPoFolders(): Promise<string[]> {
  try {
    const response = await browserTransport.fetch(PO_FOLDERS_API_ROUTE);
    if (!response.ok) return [];
    const body = (await response.json()) as { directories?: unknown };
    return Array.isArray(body.directories)
      ? body.directories.filter((directory): directory is string => typeof directory === 'string')
      : [];
  } catch {
    return []; // Found folders are a shortcut; naming or browsing still works without them.
  }
}

export async function runWebMutation<T>(
  input: MutationTarget,
  path: string,
  init: RequestInit,
  options: {
    trustedEpoch: TrustedMutationEpoch;
    cloud?: CloudMutationRequest;
    stepUp?: boolean;
    decode: (response: Response) => Promise<T>;
    apply?: (value: T) => void;
  },
): Promise<T> {
  const target = captureMutationTarget(input);
  validateMutationPath(target, path);
  const { scope } = target;
  const validate = () => assertMutationCurrent(target, options.trustedEpoch);
  const check = () => {
    if (scope.kind === 'local-hub' && defaultHostId() !== undefined) throw new Error('Local hub unavailable.');
    validate();
  };
  const transport = scope.kind === 'paired-host' ? browserTransportForHost(scope.hostId) : browserTransport;
  const guarded: typeof browserTransport = {
    active: transport.active,
    async fetch(route, request) {
      check();
      if (scope.kind !== 'cloud-host') return transport.fetch(route, request);
      if (!options.cloud) throw new Error('Cloud transport unavailable.');
      return options.cloud(scope.hostId, route, request, check);
    },
  };
  const response =
    options.stepUp === false ? await guarded.fetch(path, init) : await fetchWithStepUp(path, init, undefined, guarded);
  check();
  const value = await options.decode(response);
  check();
  options.apply?.(value);
  return value;
}

type CloudMutationRequest = (
  hostId: string,
  path: string,
  init: RequestInit | undefined,
  check: () => void,
) => Promise<Response>;
let cloudBinding: { request: CloudMutationRequest } | undefined;

export function bindCloudMutationRequest(request: CloudMutationRequest): () => void {
  const binding = { request };
  cloudBinding = binding;
  return () => {
    if (cloudBinding === binding) cloudBinding = undefined;
  };
}

interface HubWriteResult {
  ok: boolean;
  status: number;
  body: unknown;
  current: () => boolean;
  transport: typeof browserTransport;
}

// The caller resumes in a later microtask than the adapter's final decode check.
function assertWriteCurrent(response: HubWriteResult): void {
  if (!response.current()) throw new Error('The host changed.');
}

/** Capture once, including the owner used for optional follow-up reads. */
async function hubWrite(
  path: string,
  init: RequestInit,
  explicitHost?: string,
  stepUp = true,
  stillCurrent?: () => boolean,
): Promise<HubWriteResult> {
  const { hostId: owner, workspaceId, sessionId } = mutationAddress(path);
  const defaultHost = defaultHostId();
  const hostId = explicitHost ?? owner ?? defaultHost;
  const scope: MutationTarget['scope'] =
    hostId === undefined
      ? { kind: 'local-hub' }
      : { kind: hostId === PO_CLOUD_HOST_ID ? 'cloud-host' : 'paired-host', hostId };
  const transport = hostId === undefined ? browserTransport : browserTransportForHost(hostId);
  const binding = cloudBinding;
  // A bound HTTP host need not be encrypted. Losing a previously active channel is a trust change.
  const sealed = transport.active();
  const epoch = () => hubMutationState().hostAuthOwnerEpochs?.[hostId ?? 'default'] ?? 0;
  const hostAuthOwnerEpoch = epoch();
  const current = () => {
    if (stillCurrent && !stillCurrent()) return false;
    if (hostAuthOwnerEpoch !== epoch() || (explicitHost === undefined && !owner && defaultHost !== defaultHostId()))
      return false;
    const state = hubMutationState();
    if (hostId === undefined ? state.updateRequired : state.updateRequiredHosts?.[hostId]) return false;
    if (sessionId && (state.byId[sessionId]?.canInteract === false || state.interactions?.[sessionId] === false))
      return false;
    if (scope.kind === 'cloud-host')
      return binding === cloudBinding && (binding !== undefined || defaultHostId() === hostId);
    return !sealed || transport.active();
  };
  return runWebMutation({ scope, workspaceId, sessionId, hostAuthOwnerEpoch }, path, init, {
    trustedEpoch: () => (current() ? hostAuthOwnerEpoch : undefined),
    stepUp,
    cloud: binding?.request ?? ((_host, route, request) => transport.fetch(route, request)),
    decode: async (response) => ({
      ok: response.ok,
      status: response.status,
      body: (await response.json().catch(() => undefined)) as unknown,
      current,
      transport,
    }),
  });
}
