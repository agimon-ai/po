import type { FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { defineServiceContract, type AdmittedSessionReadContext } from '@agimon-ai/po-core/serverPlugin';
import { Effect, type Path } from 'effect';

import { emptyDocument, type TaskDocument } from '../../models/task';
import { resolveSessionKey } from '../paths';
import { projectTasks, type TaskProjection } from '../taskProjection';
import { normalizeDocument, TaskStore } from '../taskStore';

export interface SavedTaskRead {
  readonly readContext?: AdmittedSessionReadContext;
  readonly sessionId: string;
  readonly cwd: string;
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly path: Path.Path;
  readonly files: FileSystem;
}

async function readSaved(input: SavedTaskRead) {
  const { readContext, sessionId, cwd, homeDirectory, environment, files, path } = input;
  if (readContext && (readContext.sessionId !== sessionId || readContext.cwd !== cwd)) return undefined;
  readContext?.signal.throwIfAborted();
  if (readContext?.readDocument) {
    const text = await readContext.readDocument();
    return text === undefined ? emptyDocument() : normalizeDocument(JSON.parse(text));
  }
  const store = new TaskStore({ path, cwd, homeDirectory, env: environment, fileSystem: files });
  store.configureSession(resolveSessionKey(sessionId, environment));
  const document = await store.readFresh(files);
  readContext?.signal.throwIfAborted();
  return document;
}

// Keep the channel's generation cache session-local. Saved cursors instead bind to
// the complete durable content, including replacements with the same revision.
async function readGraph(
  source:
    | SavedTaskRead
    | { store: Pick<TaskStore, 'snapshot' | 'readFresh'>; project: (document: TaskDocument) => TaskProjection },
) {
  if ('store' in source) {
    const before = source.store.snapshot;
    const document = await source.store.readFresh();
    return source.project(before === source.store.snapshot ? document : source.store.snapshot);
  }
  const document = await readSaved(source);
  return document && projectTasks(document, sha256(JSON.stringify([source.sessionId, document])));
}

export const taskRepository = Object.freeze({ readGraph });
export const TaskRepository = defineServiceContract<typeof taskRepository>()('po/task/repository', {
  scope: 'workspace',
  description: 'Read durable task graphs and revisions without activating task coordination.',
});
export const makeTaskRepository = Effect.sync(() => Object.freeze({ readGraph }));
