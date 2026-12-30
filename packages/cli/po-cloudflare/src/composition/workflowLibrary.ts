import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import type { PoWorkflowDefinitionSource } from '@agimon-ai/po-core/workflow';
import { spacePersonKey } from 'virtual:po-worker-bindings';

import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import type { FileRoute, WorkspaceRows } from './computerFileStore';
import { DO_HOME, type FileRow } from './doFileSystem';
// Workflow definitions on the edge: no repository, so an org's, a person's, and a self-hosted Worker's workflows are
// rows in the owner object's SQLite. A session sees each set as a flat folder of files, so po-workflow lists, scaffolds,
// edits and runs them through its file system unchanged; these routes decide which sets a session reaches.
import { durableObjectPath } from './durableObjectPath';
import { shelfWhile } from './space';

export type WorkflowLevel = 'host' | 'org' | 'personal';

const LEVELS: readonly WorkflowLevel[] = ['host', 'org', 'personal'];
const LIBRARY_ROOT = `${DO_HOME}/.po/workflows`;
const OWNER_KEY = /^[a-zA-Z0-9_-]{1,128}$/u;
// A plain name, or the `.<name>.<uuid>.tmp` file an exclusive create stages beside its target; no other dot file.
const FILE_NAME = /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}|\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}\.[0-9a-f-]{36}\.tmp)$/u;
/** A workflow is YAML; this is far past any real one and keeps a row well inside the object's limits. */
export const WORKFLOW_MAX_BYTES = 256 * 1024;
// ponytail: a fixed cap per set stops a runaway agent filling the owner. Make it a plan limit if sets grow past it.
const MAX_DEFINITIONS = 500;

export interface WorkflowDefinitionEntry {
  name: string;
  size: number;
  updatedMs: number;
}

/** The owner object's table, as its RPC methods expose it. Every call names its set; the caller decides which it may. */
export interface WorkflowDefinitionStore {
  workflowDefinitions(level: WorkflowLevel, ownerKey: string): Promise<WorkflowDefinitionEntry[]>;
  workflowDefinition(
    level: WorkflowLevel,
    ownerKey: string,
    name: string,
  ): Promise<(WorkflowDefinitionEntry & { text: string }) | undefined>;
  /** False when `onlyNew` and the name is taken. */
  putWorkflowDefinition(
    level: WorkflowLevel,
    ownerKey: string,
    name: string,
    text: string,
    onlyNew: boolean,
  ): Promise<boolean>;
  deleteWorkflowDefinition(level: WorkflowLevel, ownerKey: string, name: string): Promise<void>;
  /** False when `onlyNew` and the destination is taken. */
  renameWorkflowDefinition(
    level: WorkflowLevel,
    ownerKey: string,
    from: string,
    to: string,
    onlyNew: boolean,
  ): Promise<boolean>;
}

function assertSet(level: unknown, ownerKey: unknown): void {
  if (!LEVELS.includes(level as WorkflowLevel) || typeof ownerKey !== 'string' || !OWNER_KEY.test(ownerKey))
    throw new Error('Unknown workflow set.');
}

function assertName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !FILE_NAME.test(name)) throw new Error('A stored workflow needs a plain file name.');
}

/**
 * The owner's `workflow_definitions` table. It validates every argument again, because it serves more than one
 * session; the session side decides which sets its starter may reach.
 */
export function workflowDefinitionTable(sql: SqlStorage): WorkflowDefinitionStore {
  sql.exec(`CREATE TABLE IF NOT EXISTS workflow_definitions (
    level TEXT NOT NULL, owner_key TEXT NOT NULL, name TEXT NOT NULL, yaml TEXT NOT NULL,
    revision INTEGER NOT NULL, updated_ms INTEGER NOT NULL, PRIMARY KEY (level, owner_key, name))`);
  const entry = (row: Record<string, SqlStorageValue>): WorkflowDefinitionEntry => ({
    name: row.name as string,
    size: new TextEncoder().encode(row.yaml as string).byteLength,
    updatedMs: row.updated_ms as number,
  });
  const taken = (level: string, ownerKey: string, name: string) =>
    sql
      .exec('SELECT 1 FROM workflow_definitions WHERE level=? AND owner_key=? AND name=?', level, ownerKey, name)
      .toArray().length > 0;
  return {
    async workflowDefinitions(level, ownerKey) {
      assertSet(level, ownerKey);
      return sql
        .exec(
          'SELECT name, yaml, updated_ms FROM workflow_definitions WHERE level=? AND owner_key=? ORDER BY name',
          level,
          ownerKey,
        )
        .toArray()
        .map(entry);
    },
    async workflowDefinition(level, ownerKey, name) {
      assertSet(level, ownerKey);
      assertName(name);
      const [row] = sql
        .exec(
          'SELECT name, yaml, updated_ms FROM workflow_definitions WHERE level=? AND owner_key=? AND name=?',
          level,
          ownerKey,
          name,
        )
        .toArray();
      return row ? { ...entry(row), text: row.yaml as string } : undefined;
    },
    async putWorkflowDefinition(level, ownerKey, name, text, onlyNew) {
      assertSet(level, ownerKey);
      assertName(name);
      if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > WORKFLOW_MAX_BYTES)
        throw new Error(`A stored workflow is at most ${String(WORKFLOW_MAX_BYTES / 1024)} KiB of text.`);
      if (taken(level, ownerKey, name)) {
        if (onlyNew) return false;
      } else {
        const [{ count }] = sql
          .exec<{ count: number }>(
            'SELECT count(*) AS count FROM workflow_definitions WHERE level=? AND owner_key=?',
            level,
            ownerKey,
          )
          .toArray();
        if (count >= MAX_DEFINITIONS) throw new Error(`A workflow set holds at most ${String(MAX_DEFINITIONS)} files.`);
      }
      sql.exec(
        `INSERT INTO workflow_definitions (level, owner_key, name, yaml, revision, updated_ms) VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT (level, owner_key, name) DO UPDATE SET yaml=excluded.yaml, revision=revision + 1, updated_ms=excluded.updated_ms`,
        level,
        ownerKey,
        name,
        text,
        Date.now(),
      );
      return true;
    },
    async deleteWorkflowDefinition(level, ownerKey, name) {
      assertSet(level, ownerKey);
      assertName(name);
      sql.exec('DELETE FROM workflow_definitions WHERE level=? AND owner_key=? AND name=?', level, ownerKey, name);
    },
    async renameWorkflowDefinition(level, ownerKey, from, to, onlyNew) {
      assertSet(level, ownerKey);
      assertName(from);
      assertName(to);
      // Checked here, not by the caller: another session may have deleted it, and the delete below must not then
      // drop the destination with nothing to replace it.
      if (!taken(level, ownerKey, from)) throw new Error(`The workflow ${from} is no longer stored.`);
      if (from === to) return true;
      if (onlyNew && taken(level, ownerKey, to)) return false;
      sql.exec('DELETE FROM workflow_definitions WHERE level=? AND owner_key=? AND name=?', level, ownerKey, to);
      sql.exec(
        'UPDATE workflow_definitions SET name=?, revision=revision + 1, updated_ms=? WHERE level=? AND owner_key=? AND name=?',
        to,
        Date.now(),
        level,
        ownerKey,
        from,
      );
      return true;
    },
  };
}

/** One set seen as a flat folder: files only, named directly below `root`. */
export class WorkflowLibraryRows implements WorkspaceRows {
  constructor(
    private readonly store: WorkflowDefinitionStore,
    private readonly root: string,
    private readonly level: WorkflowLevel,
    private readonly ownerKey: string,
  ) {}

  maxFileBytes(): number {
    return WORKFLOW_MAX_BYTES;
  }

  /** The file name `target` names in this folder, or undefined for anything nested or outside it. */
  private nameOf(target: string): string | undefined {
    return durableObjectPath.dirname(target) === this.root ? durableObjectPath.basename(target) : undefined;
  }

  private nameOrThrow(target: string): string {
    const name = this.nameOf(target);
    if (name === undefined || !FILE_NAME.test(name))
      throw new Error('Stored workflows are files directly in their folder, with plain names and no subfolders.');
    return name;
  }

  async get(target: string): Promise<FileRow | undefined> {
    if (target === this.root) return { path: target, kind: 'directory', size: 0, mtimeMs: 0 };
    const name = this.nameOf(target);
    if (name === undefined || !FILE_NAME.test(name)) return undefined;
    const found = await this.store.workflowDefinition(this.level, this.ownerKey, name);
    return found ? { path: target, kind: 'file', size: found.size, mtimeMs: found.updatedMs } : undefined;
  }

  async children(directory: string): Promise<FileRow[]> {
    if (directory !== this.root) return [];
    return (await this.store.workflowDefinitions(this.level, this.ownerKey)).map((entry) => ({
      path: durableObjectPath.join(this.root, entry.name),
      kind: 'file',
      size: entry.size,
      mtimeMs: entry.updatedMs,
    }));
  }

  async load(row: FileRow): Promise<Uint8Array> {
    const found = await this.store.workflowDefinition(this.level, this.ownerKey, this.nameOrThrow(row.path));
    if (!found) throw new Error(`The workflow ${row.path} is no longer stored.`);
    return new TextEncoder().encode(found.text);
  }

  async put(target: string, kind: FileRow['kind'], content: Uint8Array | null, onlyNew?: boolean): Promise<void> {
    if (target === this.root && kind === 'directory') {
      if (onlyNew) throw new DestinationTaken({ target });
      return;
    }
    if (kind === 'directory') throw new Error('Stored workflows are files only; this folder holds no subfolders.');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(content ?? new Uint8Array());
    if (!(await this.store.putWorkflowDefinition(this.level, this.ownerKey, this.nameOrThrow(target), text, !!onlyNew)))
      throw new DestinationTaken({ target });
  }

  async delete(target: string): Promise<void> {
    if (target === this.root) throw new Error('A workflow set cannot be deleted as a folder; delete its files.');
    await this.store.deleteWorkflowDefinition(this.level, this.ownerKey, this.nameOrThrow(target));
  }

  async move(source: string, destination: string, onlyNew?: boolean): Promise<void> {
    const from = this.nameOrThrow(source);
    const to = this.nameOrThrow(destination);
    if (!(await this.store.renameWorkflowDefinition(this.level, this.ownerKey, from, to, !!onlyNew)))
      throw new DestinationTaken({ target: destination });
  }
}

export interface SessionWorkflowLibrary {
  routes: FileRoute[];
  /** For po-workflow's library binding: each set by its source name and folder. */
  sources: PoWorkflowDefinitionSource[];
}

/**
 * A session's workflow sets. A self-hosted session nobody signed in to start gets the host's one set. A started
 * session gets its starter's own set, and its org's while `isMember` holds, asked before every operation, so a starter
 * removed from the org loses the org's workflows at once. Every org member may change the org's set.
 */
export async function sessionWorkflowLibrary(
  store: WorkflowDefinitionStore,
  starter: PoSessionStarter | undefined,
  org: string | undefined,
  isMember: () => Promise<boolean>,
): Promise<SessionWorkflowLibrary> {
  const set = (level: WorkflowLevel, ownerKey: string) => {
    const root = durableObjectPath.join(LIBRARY_ROOT, level);
    return {
      route: { root, rows: new WorkflowLibraryRows(store, root, level, ownerKey) },
      source: { source: level, directory: root },
    };
  };
  if (!starter) {
    const host = set('host', 'host');
    return { routes: [host.route], sources: [host.source] };
  }
  const personal = set('personal', await spacePersonKey(starter));
  if (!org || !OWNER_KEY.test(org)) return { routes: [personal.route], sources: [personal.source] };
  const shared = set('org', org);
  return {
    routes: [personal.route, ...shelfWhile([shared.route], shared.route.root, isMember)],
    sources: [shared.source, personal.source],
  };
}
