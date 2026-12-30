import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import { Effect, Path } from 'effect';

import type { RepositoryIdentity } from '../../types/history';
import { runGoal, type GoalInvocation } from '../goalEffects';
import { type HistoryLockOptions, lockedHistory } from '../historyLock/sync';
import { type RepositoryIdentityOptions, repositoryIdentity } from '../repositoryIdentity/sync';
import { getAgentDir, readHistory, writeAtomic } from './sync';
import { HistoryTransactions } from './transactions';

const HISTORY_DIRECTORY = 'goal-history';
const CORRUPT_DIRECTORY = 'corrupt';
export interface HistoryStoreOptions extends RepositoryIdentityOptions {
  readonly path: Path.Path;
  agentDir?: string;
  lock?: HistoryLockOptions;
  now?: () => Date;
  invocation?: GoalInvocation;
}
export class GoalHistoryStore extends HistoryTransactions {
  private readonly path: Path.Path;
  private readonly fileSystem: FileSystem;
  private readonly hostProcess: PoHostProcessService;
  readonly identity: RepositoryIdentity;
  readonly historyDirectory: string;
  readonly filePath: string;
  readonly lockPath: string;
  readonly corruptDirectory: string;
  private readonly lockOptions: HistoryLockOptions;
  private readonly invocation?: GoalInvocation;

  static create(cwd: string, options: HistoryStoreOptions): Promise<GoalHistoryStore> {
    return runGoal(
      Effect.map(
        repositoryIdentity(cwd, options).pipe(Effect.provideService(Path.Path, options.path)),
        (identity) => new GoalHistoryStore(identity, options),
      ),
      options.invocation,
    );
  }

  private constructor(identity: RepositoryIdentity, options: HistoryStoreOptions) {
    super(options.now ?? (() => new Date()));
    this.identity = identity;
    const { path, fileSystem, hostProcess } = options;
    this.path = path;
    this.fileSystem = fileSystem;
    this.hostProcess = hostProcess;
    // configHomeDirectory is not Pi's agent directory; changing the fallback would orphan existing journals.
    const agentDirectory = options.agentDir ?? getAgentDir();
    this.historyDirectory = path.join(agentDirectory, HISTORY_DIRECTORY);
    this.filePath = path.join(this.historyDirectory, `${this.identity.hash}.json`);
    this.lockPath = `${this.filePath}.lock`;
    this.corruptDirectory = path.join(this.historyDirectory, CORRUPT_DIRECTORY);
    this.lockOptions = options.lock ?? {};
    this.invocation = options.invocation;
  }

  protected transaction<A>(program: Effect.Effect<A, Error>) {
    return runGoal(
      lockedHistory(this.path, this.fileSystem, this.hostProcess, this.lockPath, program, this.lockOptions),
      this.invocation,
    );
  }
  protected read() {
    return readHistory(this.path, this.fileSystem, this.filePath, this.corruptDirectory, this.identity);
  }
  protected write(content: string) {
    return writeAtomic(this.path, this.fileSystem, this.hostProcess, this.filePath, content);
  }
}
