import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  fileMutationRunner,
  getOrThrow,
  readBoundedFile,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, Result, type Path } from 'effect';

import { GoalHistoryError } from '../../dataTypes/goalErrors';
import type { RepositoryIdentity } from '../../types/history';
import { goalError, goalIo, runGoal, type GoalInvocation } from '../goalEffects';
import { decodeGoalHistoryDocument, emptyGoalHistoryDocument, GOAL_HISTORY_MAX_BYTES } from '../history/historyPolicy';
import { HistoryTransactions } from './transactions';

export interface HistoryStoreOptions {
  readonly path: Path.Path;
  fileSystem?: FileSystem;
  invocation?: GoalInvocation;
  homeDirectory?: string;
  sessionId?: string;
  now?: () => Date;
  poRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
}

/** Session-local history over the host's file store; Node keeps its repository store and process locks. */
export class GoalHistoryStore extends HistoryTransactions {
  readonly identity: RepositoryIdentity;
  readonly historyDirectory: string;
  readonly filePath: string;
  readonly corruptDirectory: string;

  static async create(_cwd: string, options: HistoryStoreOptions): Promise<GoalHistoryStore> {
    if (!options.fileSystem || !options.sessionId)
      throw new GoalHistoryError({ message: 'Edge Goal history requires session storage.' });
    return new GoalHistoryStore(options.path, options.fileSystem, options.sessionId, options.now, options.invocation);
  }

  constructor(
    private readonly path: Path.Path,
    private readonly fileSystem: FileSystem,
    sessionId: string,
    now: () => Date = () => new Date(),
    private readonly invocation?: GoalInvocation,
  ) {
    super(now);
    if (!sessionId) throw new GoalHistoryError({ message: 'Goal history requires a session id.' });
    const hash = sha256(sessionId);
    this.identity = { token: `session:${sessionId}`, root: fileSystem.cwd, hash };
    this.historyDirectory = path.join(fileSystem.cwd, '.po', 'goal-history');
    this.filePath = path.join(this.historyDirectory, `${hash}.json`);
    this.corruptDirectory = path.join(this.historyDirectory, 'corrupt');
  }

  protected transaction<A>(program: Effect.Effect<A, Error>) {
    return fileMutationRunner.forKey(this.filePath)(() => runGoal(Effect.uninterruptible(program), this.invocation));
  }
  protected write(content: string) {
    return goalIo(() => writeFileAtomic(this.fileSystem, this.filePath, content, BACKGROUND_CONTEXT, this.path));
  }
  protected read() {
    const { fileSystem, filePath, identity } = this;
    const quarantine = (error: Error) => this.quarantine(error);
    return Effect.gen(function* () {
      const data = yield* Effect.result(
        goalIo(() => readBoundedFile(fileSystem, filePath, GOAL_HISTORY_MAX_BYTES, BACKGROUND_CONTEXT)),
      );
      if (Result.isFailure(data)) {
        if (data.failure.code === 'not_found') return emptyGoalHistoryDocument(identity);
        if (data.failure.cause instanceof FileTooLargeError) return yield* quarantine(data.failure.cause);
        return yield* Effect.fail(data.failure);
      }
      return yield* Effect.try({
        try: () => decodeGoalHistoryDocument(JSON.parse(new TextDecoder().decode(data.success)), identity),
        catch: goalError,
      }).pipe(Effect.catch(quarantine));
    });
  }
  private quarantine(error: Error) {
    const { path, fileSystem, corruptDirectory, filePath, identity } = this;
    return Effect.gen(function* () {
      getOrThrow(yield* goalIo(() => fileSystem.createDir(corruptDirectory, { recursive: true }, BACKGROUND_CONTEXT)));
      const destination = path.join(corruptDirectory, identity.hash + '.' + crypto.randomUUID() + '.json');
      getOrThrow(yield* goalIo(() => fileSystem.renameFile(filePath, destination, BACKGROUND_CONTEXT)));
      return yield* Effect.fail(
        new GoalHistoryError({ message: 'Goal history was quarantined: ' + error.message, cause: error }),
      );
    });
  }
}
