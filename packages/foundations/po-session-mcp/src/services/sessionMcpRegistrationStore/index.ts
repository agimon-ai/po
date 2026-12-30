import { createSerialRunner } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { SessionMcpPersistentRegistration } from '../sessionMcpAuthorization';
import { nodeSessionMcpFiles } from '../sessionMcpFiles';
import type { SessionMcpFiles } from '../sessionMcpFiles/type';

const LEGACY_STORE_VERSION = 1;
const STORE_VERSION = 2;
const STORE_FILE = 'session-mcp-registrations.json';

export interface SessionMcpServerRecord {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly targetSessionId: string;
  readonly bindingRevision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MoveSessionMcpServerInput {
  readonly serverId: string;
  readonly expectedBindingRevision: number;
  readonly targetSessionId: string;
  readonly updatedAt: number;
}

export interface SessionMcpRegistrationStoreOptions {
  readonly path: Path.Path;
  readonly stateDir: string;
  readonly onNotice?: (message: string) => void;
  /** Where the records live. Defaults to the local disk, which a host without one must replace. */
  readonly files?: SessionMcpFiles;
}

export interface SessionMcpRegistrationStore {
  registrations(): readonly SessionMcpPersistentRegistration[];
  save(registration: SessionMcpPersistentRegistration): Promise<boolean>;
  remove(clientId: string): Promise<boolean>;
  servers(): readonly SessionMcpServerRecord[];
  readServer(serverId: string): SessionMcpServerRecord | undefined;
  isDeletedServer(serverId: string): boolean;
  saveServer(server: SessionMcpServerRecord): Promise<boolean>;
  deleteServer(serverId: string): Promise<boolean>;
  moveServer(input: MoveSessionMcpServerInput): Promise<SessionMcpServerRecord | undefined>;
}

interface StoredRegistrations {
  readonly version: number;
  readonly registrations: readonly SessionMcpPersistentRegistration[];
  readonly servers?: readonly SessionMcpServerRecord[];
  readonly deletedServerIds?: readonly string[];
}

function validServerRecord(value: unknown): value is SessionMcpServerRecord {
  if (typeof value !== 'object' || value === null) return false;
  const server = value as Partial<SessionMcpServerRecord>;
  return (
    typeof server.serverId === 'string' &&
    server.serverId.trim() !== '' &&
    typeof server.workspaceId === 'string' &&
    server.workspaceId.trim() !== '' &&
    typeof server.targetSessionId === 'string' &&
    server.targetSessionId.trim() !== '' &&
    typeof server.bindingRevision === 'number' &&
    Number.isSafeInteger(server.bindingRevision) &&
    server.bindingRevision >= 1 &&
    typeof server.createdAt === 'number' &&
    Number.isSafeInteger(server.createdAt) &&
    typeof server.updatedAt === 'number' &&
    Number.isSafeInteger(server.updatedAt)
  );
}

function validRegistration(value: unknown): value is SessionMcpPersistentRegistration {
  if (typeof value !== 'object' || value === null) return false;
  const registration = value as Partial<SessionMcpPersistentRegistration>;
  const client = registration.client;
  const binding = registration.binding;
  const storedRouting = (binding as { readonly routing?: unknown } | undefined)?.routing;
  return (
    typeof registration.verifiedAt === 'number' &&
    Number.isSafeInteger(registration.verifiedAt) &&
    typeof registration.workspaceId === 'string' &&
    registration.workspaceId.trim() !== '' &&
    typeof registration.secretHash === 'string' &&
    /^[a-f0-9]{64}$/u.test(registration.secretHash) &&
    typeof client === 'object' &&
    client !== null &&
    typeof client.clientId === 'string' &&
    typeof client.name === 'string' &&
    typeof client.redirectUri === 'string' &&
    (client.tokenEndpointAuthMethod === 'client_secret_post' ||
      ((client.tokenEndpointAuthMethod === 'api_key' || client.tokenEndpointAuthMethod === 'url_token') &&
        client.redirectUri === '' &&
        binding?.scope === 'session')) &&
    typeof client.createdAt === 'number' &&
    typeof binding === 'object' &&
    binding !== null &&
    typeof binding.clientId === 'string' &&
    typeof binding.sessionId === 'string' &&
    typeof binding.audience === 'string' &&
    (binding.scope === 'session' || binding.scope === 'restricted') &&
    (storedRouting === undefined ||
      storedRouting === 'session' ||
      storedRouting === 'conversation' ||
      storedRouting === 'single_session') &&
    Array.isArray(binding.tools) &&
    binding.tools.every((name) => typeof name === 'string') &&
    Array.isArray(binding.skills) &&
    binding.skills.every((name) => typeof name === 'string') &&
    // The format is checked on restore, so one bad prefix drops one record, not the file.
    (binding.toolPrefix === undefined || typeof binding.toolPrefix === 'string') &&
    (binding.serverId === undefined || (typeof binding.serverId === 'string' && binding.serverId.trim() !== '')) &&
    (binding.bindingRevision === undefined ||
      (typeof binding.bindingRevision === 'number' &&
        Number.isSafeInteger(binding.bindingRevision) &&
        binding.bindingRevision >= 1))
  );
}

/**
 * The local disk as this store has always read it: a file it cannot read holds no registrations, and one that
 * other users could read is made private first.
 */
function localFiles(path: Path.Path): SessionMcpFiles {
  const files = nodeSessionMcpFiles(path);
  return {
    replace: (file, text) => files.replace(file, text),
    async read(file) {
      try {
        return await files.read(file);
      } catch {
        return undefined;
      }
    },
  };
}

/** Private records for host-approved Session MCP credentials, on the local disk or in the host's own files. */
export async function createSessionMcpRegistrationStore(
  options: SessionMcpRegistrationStoreOptions,
): Promise<SessionMcpRegistrationStore> {
  const notice = options.onNotice ?? ((): void => {});
  const storePath = options.path.join(options.stateDir, STORE_FILE);
  const files = options.files ?? localFiles(options.path);
  // Set when the store could not be read or has unknown/corrupt state: nothing may overwrite it.
  let unreadable = false;
  let current = await load();
  const mutate = createSerialRunner();

  async function load(): Promise<{
    registrations: SessionMcpPersistentRegistration[];
    servers: SessionMcpServerRecord[];
    deletedServerIds: string[];
  }> {
    const empty = { registrations: [], servers: [], deletedServerIds: [] };
    let raw: string | undefined;
    try {
      raw = await files.read(storePath);
    } catch (error) {
      unreadable = true;
      notice(
        `session MCP registrations at ${storePath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
      return empty;
    }
    if (raw === undefined) return empty;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) {
        unreadable = true;
        notice(`session MCP registrations at ${storePath} are invalid; none will load`);
        return empty;
      }
      const doc = parsed as Partial<StoredRegistrations>;
      if (doc.version === LEGACY_STORE_VERSION) {
        if (!Array.isArray(doc.registrations) || !doc.registrations.every(validRegistration)) {
          unreadable = true;
          notice(`session MCP registrations at ${storePath} are invalid; none will load`);
          return empty;
        }
        return { registrations: [...doc.registrations], servers: [], deletedServerIds: [] };
      }
      if (doc.version === STORE_VERSION) {
        if (
          !Array.isArray(doc.registrations) ||
          !doc.registrations.every(validRegistration) ||
          !Array.isArray(doc.servers) ||
          !doc.servers.every(validServerRecord) ||
          (doc.deletedServerIds !== undefined &&
            (!Array.isArray(doc.deletedServerIds) ||
              !doc.deletedServerIds.every((id) => typeof id === 'string' && id.trim() !== '')))
        ) {
          unreadable = true;
          notice(`session MCP registrations at ${storePath} are invalid; none will load`);
          return empty;
        }
        return {
          registrations: [...doc.registrations],
          servers: [...doc.servers],
          deletedServerIds: [...new Set(doc.deletedServerIds ?? [])],
        };
      }
      unreadable = true;
      notice(`session MCP registrations at ${storePath} have unsupported version; none will load`);
      return empty;
    } catch {
      unreadable = true;
      notice(`session MCP registrations at ${storePath} are not valid JSON; none will load`);
      return empty;
    }
  }

  async function write(next: {
    readonly registrations: readonly SessionMcpPersistentRegistration[];
    readonly servers: readonly SessionMcpServerRecord[];
    readonly deletedServerIds: readonly string[];
  }): Promise<boolean> {
    if (unreadable) return false;
    const useV2 =
      next.servers.length > 0 ||
      next.deletedServerIds.length > 0 ||
      next.registrations.some((registration) => registration.binding.serverId !== undefined);
    const payload = useV2
      ? {
          version: STORE_VERSION,
          registrations: next.registrations,
          servers: next.servers,
          deletedServerIds: next.deletedServerIds,
        }
      : {
          version: LEGACY_STORE_VERSION,
          registrations: next.registrations,
        };
    try {
      await files.replace(storePath, `${JSON.stringify(payload, undefined, 2)}\n`);
      return true;
    } catch (error) {
      notice(
        `session MCP registrations at ${storePath} could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  return {
    registrations: () => current.registrations,
    save: (registration) =>
      mutate(async () => {
        if (
          registration.binding.serverId !== undefined &&
          current.deletedServerIds.includes(registration.binding.serverId)
        ) {
          return false;
        }
        const next = {
          ...current,
          registrations: [
            ...current.registrations.filter((held) => held.client.clientId !== registration.client.clientId),
            registration,
          ],
        };
        if (!(await write(next))) return false;
        current = next;
        return true;
      }),
    remove: (clientId) =>
      mutate(async () => {
        // A revocation the unread file may contradict cannot be promised.
        if (unreadable) return false;
        const nextRegistrations = current.registrations.filter((held) => held.client.clientId !== clientId);
        if (nextRegistrations.length === current.registrations.length) return true;
        const next = { ...current, registrations: nextRegistrations };
        if (!(await write(next))) return false;
        current = next;
        return true;
      }),
    servers: () => current.servers,
    readServer: (serverId) => current.servers.find((server) => server.serverId === serverId),
    isDeletedServer: (serverId) => current.deletedServerIds.includes(serverId),
    saveServer: (server) =>
      mutate(async () => {
        if (unreadable || !validServerRecord(server) || current.deletedServerIds.includes(server.serverId)) {
          return false;
        }
        const next = {
          ...current,
          servers: [...current.servers.filter((held) => held.serverId !== server.serverId), server],
        };
        if (!(await write(next))) return false;
        current = next;
        return true;
      }),
    deleteServer: (serverId) =>
      mutate(async () => {
        if (unreadable) return false;
        const exists = current.servers.some((held) => held.serverId === serverId);
        const hasClients = current.registrations.some((held) => held.binding.serverId === serverId);
        const alreadyDeleted = current.deletedServerIds.includes(serverId);
        if (!exists && !hasClients && alreadyDeleted) return true;
        const next = {
          registrations: current.registrations.filter((held) => held.binding.serverId !== serverId),
          servers: current.servers.filter((held) => held.serverId !== serverId),
          deletedServerIds: alreadyDeleted ? current.deletedServerIds : [...current.deletedServerIds, serverId],
        };
        if (!(await write(next))) return false;
        current = next;
        return true;
      }),
    moveServer: (input) =>
      mutate(async () => {
        if (unreadable || current.deletedServerIds.includes(input.serverId)) return undefined;
        const existing = current.servers.find((held) => held.serverId === input.serverId);
        if (existing === undefined || existing.bindingRevision !== input.expectedBindingRevision) return undefined;
        if (input.targetSessionId.trim() === '' || !Number.isSafeInteger(input.updatedAt)) return undefined;
        const updated: SessionMcpServerRecord = {
          ...existing,
          targetSessionId: input.targetSessionId,
          bindingRevision: existing.bindingRevision + 1,
          updatedAt: input.updatedAt,
        };
        const next = {
          ...current,
          servers: current.servers.map((held) => (held.serverId === input.serverId ? updated : held)),
          registrations: current.registrations.map((held) =>
            held.binding.serverId === input.serverId
              ? {
                  ...held,
                  binding: {
                    ...held.binding,
                    sessionId: updated.targetSessionId,
                    bindingRevision: updated.bindingRevision,
                  },
                }
              : held,
          ),
        };
        if (!(await write(next))) return undefined;
        current = next;
        return updated;
      }),
  };
}
