import { parsePoSessionWorkflowStep, parseStoredAssistant } from '@agimon-ai/po-core/hubChannel';
import type { SessionSummary, WorkspaceSummary } from '@agimon-ai/po-web-dashboard/types';
import { Directory, File, Paths } from 'expo-file-system';

/** Synchronous summary-only storage. remove deletes every key with the prefix. */
export interface SnapshotStorage {
  read(key: string): string | undefined;
  write(key: string, value: string): void;
  remove(prefix: string): void;
}

const SNAPSHOT_DIRECTORY = 'po-host-snapshots';

/**
 * Keys carry the issuer, account, host key and query, far past the 255-byte file name limit, so each file is
 * named by a hash of its key (two FNV-1a passes) and keeps the full key inside. A colliding key reads as no
 * snapshot rather than another key's data.
 */
export function snapshotFileName(key: string): string {
  let left = 0x811c9dc5;
  let right = 0x01000193 ^ key.length;
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ code, 0x5bd1e995) >>> 0;
  }
  return `${left.toString(16).padStart(8, '0')}${right.toString(16).padStart(8, '0')}.json`;
}

function storedKey(text: string): { key: string; value: string } | undefined {
  try {
    const record: unknown = JSON.parse(text);
    return typeof record === 'object' &&
      record !== null &&
      typeof (record as { key?: unknown }).key === 'string' &&
      typeof (record as { value?: unknown }).value === 'string'
      ? (record as { key: string; value: string })
      : undefined;
  } catch {
    return undefined;
  }
}

export const expoSnapshotStorage: SnapshotStorage = {
  read(key) {
    const file = new File(Paths.document, SNAPSHOT_DIRECTORY, snapshotFileName(key));
    if (!file.exists) return undefined;
    const stored = storedKey(file.textSync());
    return stored?.key === key ? stored.value : undefined;
  },
  write(key, value) {
    const directory = new Directory(Paths.document, SNAPSHOT_DIRECTORY);
    directory.create({ intermediates: true, idempotent: true });
    new File(directory, snapshotFileName(key)).writeSync(JSON.stringify({ key, value }));
  },
  remove(prefix) {
    const directory = new Directory(Paths.document, SNAPSHOT_DIRECTORY);
    if (!directory.exists) return;
    for (const item of directory.list()) {
      // Unreadable or older-format files carry no key to keep them, so a purge removes them too.
      const stored = item instanceof File ? storedKey(item.textSync()) : undefined;
      if (!stored || stored.key.startsWith(prefix)) item.delete();
    }
  },
};

export interface HostSnapshot {
  sessions: SessionSummary[];
  workspaces: WorkspaceSummary[];
}
type Owner = { issuer: string; subject: string } | undefined;
export function snapshotPrefix(person: Owner): string {
  return `${JSON.stringify(person ? [person.issuer, person.subject] : ['qr'])}/`;
}

/** Leases fence responses already in flight when a host or account is purged. */
export function createHostSnapshots(storage: SnapshotStorage) {
  const generations = new Map<string, number>();
  let epoch = 0;
  return {
    open(host: { id: string; person?: Owner }) {
      const key = `${snapshotPrefix(host.person)}${host.id}/`;
      const generation = generations.get(key) ?? 0;
      const admitted = epoch;
      const active = () => admitted === epoch && generation === (generations.get(key) ?? 0);
      return {
        read(): HostSnapshot | undefined {
          if (!active()) return undefined;
          try {
            const text = storage.read(key);
            if (!text) return undefined;
            const value: unknown = JSON.parse(text);
            if (typeof value !== 'object' || value === null) return undefined;
            const record = value as Record<string, unknown>;
            if (!Array.isArray(record.sessions) || !Array.isArray(record.workspaces)) return undefined;
            return {
              sessions: record.sessions.map(sessionSummary),
              workspaces: record.workspaces.map(workspaceSummary),
            };
          } catch {
            // Corrupt or unavailable storage must never block an offline startup.
            return undefined;
          }
        },
        write(snapshot: HostSnapshot): boolean {
          if (!active()) return false;
          storage.write(
            key,
            JSON.stringify({
              sessions: snapshot.sessions.map(sessionSummary),
              workspaces: snapshot.workspaces.map(workspaceSummary),
            }),
          );
          return true;
        },
      };
    },
    purgeHost(host: { id: string; person?: Owner; federationHostId?: string }) {
      const key = `${snapshotPrefix(host.person)}${host.id}/`;
      generations.set(key, (generations.get(key) ?? 0) + 1);
      storage.remove(key);
      // The calendar keys its last-known events by account and federation host (po-calendar's
      // calendarSnapshotPrefix); a forgotten computer's events must not outlive it on this phone.
      if (host.person && host.federationHostId)
        storage.remove(
          `${JSON.stringify([host.person.issuer, host.person.subject, host.federationHostId]).slice(0, -1)},`,
        );
      // An unlinked computer's events are keyed by its pairing (po-calendar's calendarPairingPrefix).
      storage.remove(`${JSON.stringify(['pairing', host.id]).slice(0, -1)},`);
    },
    purge() {
      epoch += 1;
      storage.remove('');
    },
  };
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid summary.');
  return value as Record<string, unknown>;
}
function text(record: Record<string, unknown>, key: string): string {
  if (typeof record[key] !== 'string') throw new Error('Invalid summary field.');
  return record[key];
}
/** Explicit allowlist: no transcripts, compositions, tokens or arbitrary plugin metadata. */
function sessionSummary(value: unknown): SessionSummary {
  const record = recordOf(value);
  const assistant = parseStoredAssistant(record.bot);
  const workflowStep = parsePoSessionWorkflowStep(record.workflowStep);
  return {
    id: text(record, 'id'),
    name: text(record, 'name'),
    cwd: text(record, 'cwd'),
    createdAt: text(record, 'createdAt'),
    updatedAt: text(record, 'updatedAt'),
    ...(typeof record.workspaceId === 'string' ? { workspaceId: record.workspaceId } : {}),
    ...(typeof record.parentSessionId === 'string' ? { parentSessionId: record.parentSessionId } : {}),
    ...(typeof record.sessionProvenance === 'string' ? { sessionProvenance: record.sessionProvenance } : {}),
    ...(workflowStep ? { workflowStep } : {}),
    ...(assistant ? { bot: assistant } : {}),
    ...(record.dormant === true ? { dormant: true } : {}),
    phase: 'idle',
    phaseSince: '',
    attach: 'closed',
    pendingMessageCount: 0,
    everPrompted: true,
    awaitingInput: false,
  };
}
function workspaceSummary(value: unknown): WorkspaceSummary {
  const record = recordOf(value);
  return {
    id: text(record, 'id'),
    root: text(record, 'root'),
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    ...(record.kind === 'session' ? { kind: 'session' as const } : {}),
    available: false,
  };
}

export const hostSnapshots = createHostSnapshots(expoSnapshotStorage);
export function purgeHostSnapshots(): void {
  hostSnapshots.purge();
}

/**
 * A list-valued snapshot port (the calendar keeps event arrays) over the same string storage, so the account
 * purge clears it too. Unreadable or unexpected data reads as no snapshot, never as an error.
 */
export function jsonListSnapshots<T>(storage: SnapshotStorage, accept: (value: unknown) => value is T) {
  return {
    read(key: string): readonly T[] | undefined {
      try {
        const value: unknown = JSON.parse(storage.read(key) ?? 'null');
        return Array.isArray(value) && value.every(accept) ? value : undefined;
      } catch {
        return undefined;
      }
    },
    write(key: string, items: readonly T[]): void {
      storage.write(key, JSON.stringify(items));
    },
    remove: (prefix: string): void => storage.remove(prefix),
  };
}

/** The fields the calendar needs to place and label a last-known event. */
export function isDisplayEvent(value: unknown): value is { id: string; homeHostId: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { homeHostId?: unknown }).homeHostId === 'string'
  );
}

export const calendarSnapshots = jsonListSnapshots(expoSnapshotStorage, isDisplayEvent);
