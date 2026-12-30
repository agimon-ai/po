import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';
import type { Path } from 'effect';

import { createPortableSessionMcpActivityStore } from '../sessionMcpActivity/portable';
import { createSessionMcpConversationStore } from '../sessionMcpConversations';
import { fileSystemSessionMcpDirectories, fileSystemSessionMcpFiles } from '../sessionMcpFiles/fileSystem';
import { createSessionMcpRegistrationStore } from '../sessionMcpRegistrationStore';

export interface FileSystemSessionMcpStateOptions {
  readonly path: Path.Path;
  /** The host's files, such as a Durable Object's. Registrations and conversation bindings live here. */
  readonly fs: FileSystem;
  /** A migrated session namespace or a host-owned SQLite database. Neither is closed. */
  readonly database: ScopedPoDbNamespace | SqliteDatabase;
  /** Absolute directory in `fs` that holds the state files. */
  readonly stateDir: string;
  /** Restricts temporary state files on the injected filesystem, not the process filesystem. */
  readonly setMode?: (file: string, mode: number) => Promise<void>;
  readonly onNotice?: (message: string) => void;
}

/**
 * Everything `createSessionMcpRoutes` persists or asks of the disk, over a host's own files and database
 * instead of Node's. Pass each member to the matching route option.
 */
export async function createFileSystemSessionMcpState(options: FileSystemSessionMcpStateOptions) {
  const files = fileSystemSessionMcpFiles(options.path, options.fs, options.setMode);
  const [registrationStore, conversationStore] = await Promise.all([
    createSessionMcpRegistrationStore({
      path: options.path,
      stateDir: options.stateDir,
      onNotice: options.onNotice,
      files,
    }),
    createSessionMcpConversationStore(options.path, options.stateDir, files),
  ]);
  const activityStore = await createPortableSessionMcpActivityStore(options.database);
  return {
    path: options.path,
    directories: fileSystemSessionMcpDirectories(options.fs),
    registrationStore,
    conversationStore,
    activityStore,
  };
}

export type FileSystemSessionMcpState = Awaited<ReturnType<typeof createFileSystemSessionMcpState>>;
