import type { PoLogger } from '@agimon-ai/po-contract/observability';

import { WORKSPACES_API_ROUTE, type SessionSummary, type WorkspaceSummary } from '../../types/hub';
import { dashboardLogger } from './dashboardLogger';
import { qualifyHostId } from './hostIdentity';
import { asWorkspace } from './workspaceSummary';

/** The cloud lists what its org owns; the client asks again on this cadence. */
export const CLOUD_HUB_POLL_MS = 15_000;
/** Consecutive poll failures before escalating from transient debug retries to a warning. */
export const CLOUD_HUB_SUSTAINED_POLL_FAILURES = 3;

/** What a Po Cloud org answers, keyed in the runtime namespace of the host record that reaches it. */
export interface CloudHubSnapshot {
  workspaces: WorkspaceSummary[];
  sessions: SessionSummary[];
}

/** Omitted inherits the workspace default; null deliberately chooses no profile. */
export type CloudProfileChoice = string | null | undefined;
export interface CloudSessionPreview {
  workspaceId: string;
  choice: CloudProfileChoice;
  team?: { name: string; memberCount: number };
  profiles: { name: string; displayName: string }[];
  expectedAudience: 'private' | 'org';
  expectedProfile: null | { scope: 'member'; id: string } | { scope: 'org'; id: string; version: number };
}

function selection(choice: CloudProfileChoice) {
  return choice === undefined ? {} : { selection: { profile: choice } };
}

/** The caller owns credentials: it adds the session cookie and org header, never this module. */
export type CloudHubFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<Response>;

export interface CloudHubOptions {
  /** The canonical host UUID the views are qualified with. */
  hostId: string;
  /** HTTPS origin of the Po Cloud worker. */
  origin: string;
  fetch: CloudHubFetch;
  /** Disable opt-in `GET /api/directory` and use legacy `1+W` routes when false. */
  useDirectory?: boolean;
  /** Optional logger override for polling diagnostics. */
  logger?: PoLogger;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function failure(response: Response): Promise<Error> {
  const text = await response.text().catch(() => '');
  let message = text;
  try {
    const body: unknown = JSON.parse(text);
    if (isRecord(body) && typeof body.error === 'string') message = body.error;
  } catch {
    // Cloud refusals are plain text; the text itself is the message.
  }
  return new Error(message.trim() || `Po Cloud answered ${response.status}.`);
}

/**
 * Lists a Po Cloud org's workspaces and sessions over plain HTTP. DOM-free: phones and the desktop
 * inject their own fetch, which carries the identity cookie and `x-po-org`.
 */
export function createCloudHub(options: CloudHubOptions) {
  const base = options.origin.replace(/\/+$/u, '');
  const workspacePath = (workspaceId: string) => `${base}${WORKSPACES_API_ROUTE}/${encodeURIComponent(workspaceId)}`;
  const qualify = (id: string) => qualifyHostId(options.hostId, id);
  const local = (id: string) => (id.startsWith(`${options.hostId}/`) ? id.slice(options.hostId.length + 1) : id);

  const readJson = async (url: string, signal?: AbortSignal): Promise<unknown> => {
    const response = await options.fetch(url, signal === undefined ? { method: 'GET' } : { method: 'GET', signal });
    if (!response.ok) throw await failure(response);
    return response.json();
  };

  const listSessions = async (workspaceId: string, signal?: AbortSignal): Promise<SessionSummary[]> => {
    const body = await readJson(`${workspacePath(workspaceId)}/sessions`, signal);
    if (!isRecord(body) || !Array.isArray(body.sessions)) throw new Error('Po Cloud returned an invalid session list.');
    return body.sessions.flatMap((session) =>
      isRecord(session) && typeof session.id === 'string' && typeof session.name === 'string'
        ? [{ ...(session as unknown as SessionSummary), id: qualify(session.id), workspaceId: qualify(workspaceId) }]
        : [],
    );
  };

  let directorySupported = options.useDirectory !== false;
  let cachedDirectory: { etag: string; snapshot: CloudHubSnapshot } | undefined;

  const listLegacy = async (signal?: AbortSignal): Promise<CloudHubSnapshot> => {
    const body = await readJson(`${base}${WORKSPACES_API_ROUTE}`, signal);
    if (!isRecord(body) || !Array.isArray(body.workspaces))
      throw new Error('Po Cloud returned an invalid workspace list.');
    const localWorkspaces = body.workspaces
      .map(asWorkspace)
      .filter((entry): entry is WorkspaceSummary => entry !== undefined);
    // One unreadable workspace fails the whole list, so a partial answer never drops live sessions.
    const sessions = await Promise.all(localWorkspaces.map((workspace) => listSessions(workspace.id, signal)));
    return {
      workspaces: localWorkspaces.map((workspace) => ({ ...workspace, id: qualify(workspace.id) })),
      sessions: sessions.flat(),
    };
  };

  const list = async (signal?: AbortSignal): Promise<CloudHubSnapshot> => {
    if (!directorySupported) return listLegacy(signal);
    const requestDirectory = (etag?: string) =>
      options.fetch(`${base}/api/directory`, {
        method: 'GET',
        ...(etag !== undefined ? { headers: { 'if-none-match': etag } } : {}),
        ...(signal === undefined ? {} : { signal }),
      });
    const sentEtag = cachedDirectory?.etag;
    let response = await requestDirectory(sentEtag);
    if (response.status === 304) {
      if (sentEtag !== undefined && cachedDirectory?.etag === sentEtag) return cachedDirectory.snapshot;
      cachedDirectory = undefined;
      response = await requestDirectory(undefined);
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      directorySupported = false;
      cachedDirectory = undefined;
      return listLegacy(signal);
    }
    if (!response.ok) {
      cachedDirectory = undefined;
      throw await failure(response);
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || body.version !== 1 || !Array.isArray(body.workspaces) || !Array.isArray(body.sessions)) {
      cachedDirectory = undefined;
      throw new Error('Po Cloud returned an invalid directory snapshot.');
    }
    const workspaces = body.workspaces
      .map(asWorkspace)
      .filter((entry): entry is WorkspaceSummary => entry !== undefined)
      .map((workspace) => ({ ...workspace, id: qualify(workspace.id) }));
    const sessions = body.sessions.flatMap((session) => {
      if (!isRecord(session) || typeof session.id !== 'string' || typeof session.name !== 'string') return [];
      const workspaceId = typeof session.workspaceId === 'string' ? qualify(session.workspaceId) : undefined;
      const parentSessionId =
        typeof session.parentSessionId === 'string' ? qualify(session.parentSessionId) : undefined;
      return [
        {
          ...(session as unknown as SessionSummary),
          id: qualify(session.id),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        },
      ];
    });
    const snapshot: CloudHubSnapshot = { workspaces, sessions };
    const etag = response.headers.get('etag');
    cachedDirectory = etag ? { etag, snapshot } : undefined;
    return snapshot;
  };

  return {
    list,
    async previewSession(workspaceId: string, choice?: CloudProfileChoice): Promise<CloudSessionPreview> {
      const path = workspacePath(local(workspaceId));
      const response = await options.fetch(path + '/sessions/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(selection(choice)),
      });
      if (!response.ok) throw await failure(response);
      const body: unknown = await response.json();
      const profile = isRecord(body) ? body.expectedProfile : undefined;
      const expectedAudience = isRecord(profile) && profile.scope === 'member' ? 'private' : 'org';
      if (
        !isRecord(body) ||
        !(
          profile === null ||
          (isRecord(profile) &&
            typeof profile.id === 'string' &&
            profile.id &&
            (profile.scope === 'member' ||
              (profile.scope === 'org' &&
                typeof profile.version === 'number' &&
                profile.version > 0 &&
                Number.isSafeInteger(profile.version))))
        ) ||
        body.expectedAudience !== expectedAudience ||
        (choice !== undefined &&
          choice !== (profile === null ? null : profile.scope === 'member' ? profile.id : 'org:' + profile.id))
      )
        throw new Error('Po Cloud returned an invalid audience preview.');
      const catalog = await readJson(path + '/plugins/profile/launch-profiles');
      if (!isRecord(catalog) || !Array.isArray(catalog.profiles))
        throw new Error('Po Cloud returned an invalid profile catalog.');
      const profiles = catalog.profiles.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.name !== 'string') return [];
        const displayName =
          isRecord(entry.identity) && typeof entry.identity.name === 'string'
            ? entry.identity.name
            : entry.name.replace(/^org:/u, '');
        return [{ name: entry.name, displayName }];
      });
      return {
        workspaceId,
        choice,
        profiles,
        expectedAudience,
        expectedProfile: profile as CloudSessionPreview['expectedProfile'],
      };
    },
    /** Starts a cloud session in one of this org's workspaces and returns its qualified id. */
    async createSession(workspaceId: string, name?: string, preview?: CloudSessionPreview): Promise<string> {
      if (preview && local(workspaceId) !== local(preview.workspaceId)) throw new Error('The workspace changed.');
      const response = await options.fetch(`${workspacePath(local(workspaceId))}/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          ...(preview && {
            ...selection(preview.choice),
            expectedAudience: preview.expectedAudience,
            expectedProfile: preview.expectedProfile,
          }),
        }),
      });
      if (preview && response.status === 409) throw new Error('cloud_preview_changed');
      if (!response.ok) throw await failure(response);
      const body: unknown = await response.json();
      if (!isRecord(body) || typeof body.sessionId !== 'string')
        throw new Error('Po Cloud returned an invalid session.');
      return qualify(body.sessionId);
    },
    /** Deletes one cloud session; both ids may be qualified. */
    async deleteSession(workspaceId: string, sessionId: string): Promise<void> {
      const response = await options.fetch(
        `${workspacePath(local(workspaceId))}/sessions/${encodeURIComponent(local(sessionId))}`,
        { method: 'DELETE' },
      );
      if (!response.ok) throw await failure(response);
    },
    /**
     * Lists now, then again every interval until stopped. A failed round reports and keeps polling.
     * `subscribe` hands out a refresh that lists at once, for a host that says when its list changed.
     */
    poll(handlers: {
      onSnapshot(snapshot: CloudHubSnapshot): void;
      onError?(error: Error): void;
      intervalMs?: number;
      subscribe?(refresh: () => void): () => void;
    }): () => void {
      const controller = new AbortController();
      const log = options.logger ?? dashboardLogger;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let running = false;
      let stale = false;
      let consecutiveFailures = 0;
      const round = async () => {
        running = true;
        stale = false;
        try {
          const snapshot = await list(controller.signal);
          consecutiveFailures = 0;
          if (!controller.signal.aborted) handlers.onSnapshot(snapshot);
        } catch (error) {
          if (!controller.signal.aborted) {
            consecutiveFailures += 1;
            const failureError = error instanceof Error ? error : new Error('Po Cloud is unreachable.');
            if (handlers.onError) handlers.onError(failureError);
            else if (consecutiveFailures >= CLOUD_HUB_SUSTAINED_POLL_FAILURES) {
              log.warn('Po Cloud polling failed:', { consecutiveFailures, error: failureError });
            } else {
              log.debug('Po Cloud polling retry failed:', { consecutiveFailures, error: failureError });
            }
          }
        }
        running = false;
        if (controller.signal.aborted) return;
        // A change reported during the round may have missed its answer, so the list is read once more.
        if (stale) void round();
        else timer = setTimeout(() => void round(), handlers.intervalMs ?? CLOUD_HUB_POLL_MS);
      };
      void round();
      const unsubscribe = handlers.subscribe?.(() => {
        if (controller.signal.aborted) return;
        if (running) {
          stale = true;
          return;
        }
        if (timer !== undefined) clearTimeout(timer);
        void round();
      });
      return () => {
        unsubscribe?.();
        controller.abort();
        if (timer !== undefined) clearTimeout(timer);
      };
    },
  };
}

export type CloudHub = ReturnType<typeof createCloudHub>;
