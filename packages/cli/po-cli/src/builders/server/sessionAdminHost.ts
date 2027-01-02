import type {
  SessionAdminDomainsRequest,
  SessionAdminDomainsResolved,
  SessionAdminHostService,
  SessionAdminRequest,
  SessionAdminResolved,
  SessionAdminSession,
  SessionAdminWorkspace,
} from '@agimon-ai/po-core/help';
import { Base64Url } from 'effect/encoding';

export interface SessionAdminHostWorkspace {
  readonly id: string;
  readonly name?: string;
  readonly root: string;
  readonly kind?: 'workspace' | 'session';
  readonly available?: boolean;
  /** Set when a sandbox provider runs this workspace instead of this host. */
  readonly sandbox?: string;
}

export interface SessionAdminHostSession {
  readonly id: string;
  readonly name: string;
  readonly workspaceId?: string;
}

export interface SessionAdminResolvedProfile {
  readonly profile?: string;
  /** Material profile configuration digest or canonical JSON so profile drift invalidates approval. */
  readonly profileFingerprint?: string;
}

export interface SessionAdminHostOptions {
  readonly isAuthorized: () => boolean;
  readonly currentWorkspaceId: () => string | undefined;
  readonly workspaces: () => readonly SessionAdminHostWorkspace[];
  readonly resolveProfile: (
    workspace: SessionAdminHostWorkspace,
    requestedProfile: string | undefined,
  ) => Promise<SessionAdminResolvedProfile>;
  readonly createSession: (request: {
    readonly workspaceId: string;
    readonly cwd: string;
    readonly name: string;
    readonly selection?: { readonly profile?: string };
  }) => Promise<{ readonly sessionId: string }>;
  readonly markAssistant: (sessionId: string) => Promise<boolean>;
  readonly promptSession: (sessionId: string, prompt: string) => Promise<void>;
  /** Open sessions the host owner started, without the calling session. */
  readonly sessions: () => readonly SessionAdminHostSession[];
  /** Calls the target session's own domains API, which validates and coordinates the switch. */
  readonly requestDomains: (sessionId: string, request: Request) => Promise<Response>;
  readonly sha256: (bytes: Uint8Array) => Uint8Array;
}

interface CreatedSessionState {
  readonly assistantRequired: boolean;
  assistantPending: boolean;
  assistantConfirmed: boolean;
  readonly expectedPrompt?: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

export function serializeProfileFingerprint(profile: unknown): string | undefined {
  if (profile === undefined) return undefined;
  return JSON.stringify(canonicalize(profile));
}

function workspaceDisplayName(workspace: SessionAdminHostWorkspace): string {
  return workspace.name?.trim() || workspace.id;
}

function isAuthorizedWorkspace(workspace: SessionAdminHostWorkspace): boolean {
  return workspace.kind !== 'session' && workspace.available !== false;
}

const sameNames = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((name) => b.includes(name));

const isNames = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((name) => typeof name === 'string');

export function createSessionAdminHost(options: SessionAdminHostOptions): SessionAdminHostService {
  const createdSessions = new Map<string, CreatedSessionState>();

  const assertAuthorized = (): void => {
    if (!options.isAuthorized()) {
      throw new Error('Session administration requires an active host-owner session.');
    }
  };

  const authorizedWorkspaces = (): readonly SessionAdminHostWorkspace[] =>
    options.workspaces().filter(isAuthorizedWorkspace);

  const resolveInternal = async (
    request: SessionAdminRequest,
  ): Promise<{ readonly resolved: SessionAdminResolved; readonly workspace: SessionAdminHostWorkspace }> => {
    assertAuthorized();
    if (!request || typeof request !== 'object') {
      throw new Error('Session creation request must be an object.');
    }
    if (typeof request.name !== 'string' || request.name.trim() === '') {
      throw new Error('Session name is required.');
    }
    const name = request.name.trim();
    if (request.assistant !== undefined && typeof request.assistant !== 'boolean') {
      throw new Error('assistant must be a boolean.');
    }
    const assistant = request.assistant === true;
    if (request.prompt !== undefined && typeof request.prompt !== 'string') {
      throw new Error('prompt must be a string.');
    }
    const prompt = request.prompt !== undefined && request.prompt.trim() !== '' ? request.prompt : undefined;

    const allowed = authorizedWorkspaces();
    let workspace: SessionAdminHostWorkspace | undefined;
    if (request.workspaceId !== undefined) {
      if (typeof request.workspaceId !== 'string' || request.workspaceId.trim() === '') {
        throw new Error('workspaceId must be a non-empty workspace id.');
      }
      const requestedWorkspaceId = request.workspaceId.trim();
      workspace = allowed.find((entry) => entry.id === requestedWorkspaceId);
      if (!workspace) {
        throw new Error(`Workspace '${requestedWorkspaceId}' is not an authorized workspace on this host.`);
      }
    } else {
      const currentId = options.currentWorkspaceId();
      workspace = currentId === undefined ? undefined : allowed.find((entry) => entry.id === currentId);
      if (!workspace) {
        throw new Error(
          'The current session has no authorized workspace. Call sessionAdmin.listWorkspaces() and specify workspaceId explicitly.',
        );
      }
    }

    let requestedProfile: string | undefined;
    if (request.profile !== undefined) {
      if (typeof request.profile !== 'string' || request.profile.trim() === '') {
        throw new Error('profile must be a non-empty profile name.');
      }
      requestedProfile = request.profile.trim();
    }
    const workspaceName = workspaceDisplayName(workspace);
    const resolvedProfileResult = await options.resolveProfile(workspace, requestedProfile);
    const resolvedProfile = resolvedProfileResult.profile;
    if (requestedProfile !== undefined && resolvedProfile !== requestedProfile) {
      throw new Error(`Profile '${requestedProfile}' is not available in workspace '${workspaceName}'.`);
    }

    const fingerprintPayload = JSON.stringify({
      v: 1,
      name,
      workspaceId: workspace.id,
      workspaceName,
      workspaceRoot: workspace.root,
      profile: resolvedProfile ?? null,
      profileFingerprint: resolvedProfileResult.profileFingerprint ?? null,
      assistant,
      prompt: prompt ?? null,
    });
    const fingerprint = Base64Url.encode(options.sha256(new TextEncoder().encode(fingerprintPayload)));

    const resolved: SessionAdminResolved = {
      name,
      workspaceId: workspace.id,
      workspaceName,
      ...(resolvedProfile === undefined ? {} : { profile: resolvedProfile }),
      assistant,
      ...(prompt === undefined ? {} : { prompt }),
      fingerprint,
    };
    return { resolved, workspace };
  };

  // Unlike creation, a session in the default workspace is a valid target.
  const targetSessions = (): readonly SessionAdminSession[] => {
    const known = new Map(options.workspaces().map((workspace) => [workspace.id, workspace]));
    return options.sessions().flatMap((session) => {
      const workspace = session.workspaceId === undefined ? undefined : known.get(session.workspaceId);
      if (!workspace || workspace.available === false || workspace.sandbox !== undefined) return [];
      return [
        {
          id: session.id,
          name: session.name.trim() || session.id,
          workspaceId: workspace.id,
          workspaceName: workspaceDisplayName(workspace),
        },
      ];
    });
  };

  const requestDomains = async (sessionId: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const response = await options.requestDomains(
      sessionId,
      new Request(
        'http://po.local' + path,
        body === undefined
          ? undefined
          : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      ),
    );
    const reply: unknown = await response.json().catch(() => undefined);
    const record = typeof reply === 'object' && reply !== null ? (reply as Record<string, unknown>) : {};
    if (!response.ok)
      throw new Error(
        "The session's domains are unavailable: " +
          (typeof record.error === 'string' ? record.error : 'status ' + response.status),
      );
    return record;
  };

  const resolveDomains = async (request: SessionAdminDomainsRequest): Promise<SessionAdminDomainsResolved> => {
    assertAuthorized();
    const findTarget = () => targetSessions().find((session) => session.id === request.sessionId);
    if (!findTarget())
      throw new Error(
        "Session '" + request.sessionId + "' is not another open session. Use sessionAdmin.listSessions().",
      );
    const [current, available] = await Promise.all([
      requestDomains(request.sessionId, '/current'),
      requestDomains(request.sessionId, '/options'),
    ]);
    assertAuthorized();
    const target = findTarget();
    if (!target) throw new Error('The session closed. Nothing changed.');
    if (!isNames(current.domains) || !Array.isArray(available.options))
      throw new Error("The session's domains could not be read.");
    const names = available.options.map((option: { id?: unknown }) => option.id);
    const unknown = request.domains.filter((name) => !names.includes(name));
    if (unknown.length > 0)
      throw new Error(
        'Not a domain of that session: ' + unknown.join(', ') + '. Available: ' + (names.join(', ') || 'none') + '.',
      );
    return {
      sessionId: target.id,
      sessionName: target.name,
      workspaceId: target.workspaceId,
      workspaceName: target.workspaceName,
      currentDomains: [...current.domains],
      domains: [...request.domains],
    };
  };

  return {
    async listSessions(): Promise<readonly SessionAdminSession[]> {
      assertAuthorized();
      return targetSessions();
    },

    resolveDomains,

    async setDomains(resolved, requestId) {
      const fresh = await resolveDomains({ sessionId: resolved.sessionId, domains: resolved.domains });
      if (fresh.workspaceId !== resolved.workspaceId || !sameNames(fresh.currentDomains, resolved.currentDomains))
        throw new Error("The session's domains or workspace changed since approval. Request fresh approval.");
      const { status } = await requestDomains(resolved.sessionId, '/pick', { requestId, domains: resolved.domains });
      if (status !== 'accepted' && status !== 'unchanged')
        throw new Error('The session did not confirm the domain change. Check its domains before asking again.');
      return { status };
    },

    async listWorkspaces(): Promise<readonly SessionAdminWorkspace[]> {
      assertAuthorized();
      return authorizedWorkspaces().map((workspace) => ({
        id: workspace.id,
        name: workspaceDisplayName(workspace),
      }));
    },

    async resolve(request: SessionAdminRequest): Promise<SessionAdminResolved> {
      const { resolved } = await resolveInternal(request);
      return resolved;
    },

    async create(resolved: SessionAdminResolved): Promise<{ readonly sessionId: string }> {
      assertAuthorized();
      if (!resolved || typeof resolved !== 'object' || typeof resolved.fingerprint !== 'string') {
        throw new Error('Approved session creation payload is invalid.');
      }
      const { resolved: fresh, workspace } = await resolveInternal({
        name: resolved.name,
        workspaceId: resolved.workspaceId,
        ...(resolved.profile === undefined ? {} : { profile: resolved.profile }),
        assistant: resolved.assistant,
        ...(resolved.prompt === undefined ? {} : { prompt: resolved.prompt }),
      });
      if (
        fresh.fingerprint !== resolved.fingerprint ||
        fresh.name !== resolved.name ||
        fresh.workspaceId !== resolved.workspaceId ||
        fresh.workspaceName !== resolved.workspaceName ||
        fresh.profile !== resolved.profile ||
        fresh.assistant !== resolved.assistant ||
        fresh.prompt !== resolved.prompt
      ) {
        throw new Error(
          'The approved session destination, profile, or parameters changed since approval. Request fresh approval.',
        );
      }
      assertAuthorized();
      const stillAuthorized = authorizedWorkspaces().find(
        (entry) =>
          entry.id === workspace.id &&
          entry.root === workspace.root &&
          workspaceDisplayName(entry) === fresh.workspaceName,
      );
      if (!stillAuthorized) {
        throw new Error(
          'The approved session destination is no longer authorized or changed since approval. Request fresh approval.',
        );
      }
      const created = await options.createSession({
        workspaceId: workspace.id,
        cwd: workspace.root,
        name: fresh.name,
        ...(fresh.profile === undefined ? {} : { selection: { profile: fresh.profile } }),
      });
      if (fresh.assistant || fresh.prompt !== undefined) {
        createdSessions.set(created.sessionId, {
          assistantRequired: fresh.assistant,
          assistantPending: false,
          assistantConfirmed: !fresh.assistant,
          ...(fresh.prompt === undefined ? {} : { expectedPrompt: fresh.prompt }),
        });
      }
      return { sessionId: created.sessionId };
    },

    async markAssistant(sessionId: string): Promise<void> {
      assertAuthorized();
      const created = createdSessions.get(sessionId);
      if (!created) {
        throw new Error('Only a session created by this sessionAdmin request can be marked as a trusted assistant.');
      }
      if (!created.assistantRequired || created.assistantConfirmed || created.assistantPending) {
        throw new Error('Trusted assistant status was not approved or was already processed for this session.');
      }
      created.assistantPending = true;
      let confirmed = false;
      try {
        confirmed = await options.markAssistant(sessionId);
      } catch (error) {
        createdSessions.delete(sessionId);
        throw error;
      }
      if (!confirmed) {
        createdSessions.delete(sessionId);
        throw new Error('The new session could not be confirmed as a trusted assistant.');
      }
      created.assistantPending = false;
      created.assistantConfirmed = true;
      if (created.expectedPrompt === undefined) {
        createdSessions.delete(sessionId);
      }
    },

    async prompt(sessionId: string, promptText: string): Promise<void> {
      assertAuthorized();
      const created = createdSessions.get(sessionId);
      if (!created) {
        throw new Error('Only a session created by this sessionAdmin request can receive an initial prompt.');
      }
      if (created.assistantRequired && !created.assistantConfirmed) {
        throw new Error('Trusted assistant designation must be confirmed before sending the initial prompt.');
      }
      if (typeof promptText !== 'string' || promptText.trim() === '') {
        throw new Error('Initial prompt must be a non-empty string.');
      }
      if (created.expectedPrompt === undefined || promptText !== created.expectedPrompt) {
        throw new Error('Initial prompt does not match the approved prompt for this session.');
      }
      createdSessions.delete(sessionId);
      await options.promptSession(sessionId, promptText);
    },
  };
}
