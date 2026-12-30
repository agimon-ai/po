import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Exit, Scope, Semaphore } from 'effect';

import type { TaskStoreOptions } from '.';
import { tempPathFor } from '../paths';

// One durable host owns a file namespace. Serialize its read/modify/write operations across store instances.
const mutations = new Map<string, { lock: Semaphore.Semaphore; users: number }>();

export class TaskPersistence {
  private readonly fs: FileSystem;

  constructor(
    private readonly options: TaskStoreOptions,
    private readonly path: () => string,
  ) {
    if (!options.fileSystem) throw new Error('Hosted task persistence requires the session filesystem.');
    this.fs = options.fileSystem;
  }

  async read(storePath: string): Promise<string> {
    const result = await this.fs.readTextFile(storePath, BACKGROUND_CONTEXT);
    if (result.ok) return result.value;
    const error = new Error(result.error.message);
    if (result.error.code === 'not_found') Object.assign(error, { code: 'ENOENT' });
    throw error;
  }

  async write(storePath: string, content: string): Promise<void> {
    const directory = await this.fs.createDir(
      this.options.path.dirname(storePath),
      { recursive: true },
      BACKGROUND_CONTEXT,
    );
    if (!directory.ok) throw new Error(directory.error.message);
    const temp = tempPathFor(storePath);
    try {
      const written = await this.fs.writeFile(temp, content, BACKGROUND_CONTEXT);
      if (!written.ok) throw new Error(written.error.message);
      const renamed = await this.fs.renameFile(temp, storePath, BACKGROUND_CONTEXT);
      if (!renamed.ok) throw new Error(renamed.error.message);
    } catch (error) {
      await this.remove(temp);
      throw error;
    }
  }

  async remove(recordPath: string): Promise<void> {
    const result = await this.fs.remove(recordPath, { force: true }, BACKGROUND_CONTEXT);
    if (!result.ok && result.error.code !== 'not_found') throw new Error(result.error.message);
  }

  /** Move a corrupt store aside so a fresh write cannot destroy it. */
  async quarantine(storePath: string): Promise<string> {
    const backup = `${storePath}.corrupt.${Date.now()}`;
    const renamed = await this.fs.renameFile(storePath, backup, BACKGROUND_CONTEXT);
    if (!renamed.ok) throw new Error(renamed.error.message);
    return backup;
  }

  async acquireLock(signal?: AbortSignal): Promise<() => Promise<void>> {
    signal?.throwIfAborted();
    const key = `${this.fs.id}:${this.path()}`;
    const entry = mutations.get(key) ?? { lock: Semaphore.makeUnsafe(1), users: 0 };
    entry.users++;
    mutations.set(key, entry);
    const scope = Scope.makeUnsafe();
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      Effect.runSync(Scope.close(scope, Exit.void));
      if (--entry.users === 0) mutations.delete(key);
    };
    try {
      await Effect.runPromise(Scope.provide(entry.lock.takeScoped(1), scope), { signal });
      return release;
    } catch (error) {
      await release();
      signal?.throwIfAborted();
      throw error;
    }
  }
}
