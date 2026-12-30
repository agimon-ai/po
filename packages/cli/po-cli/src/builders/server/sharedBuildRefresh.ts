import { createScopeCheckQueue } from './packageReloadCheck';

export interface SharedBuildRefreshRun {
  /** Set when every merged request asked for the native build alone. */
  readonly only?: 'native';
  /** Check after every await: false once the host stops or a newer generation replaced the run. */
  readonly isCurrent: () => boolean;
}

interface RefreshBatch {
  only?: 'native';
  /** Set only while every merged request is fenced; one unfenced request keeps the run current. */
  generation?: number;
  published: boolean;
}

/**
 * Serializes the host's web and native refreshes: one run in flight plus at most one trailing run that
 * every request made meanwhile joins, so overlapping requests never cancel each other. The trailing run
 * is native-only when all of its requests are.
 */
export function createSharedBuildRefresh(options: {
  isStopped: () => boolean;
  /** Publishes the current builds and resolves to whether it did. */
  run: (request: SharedBuildRefreshRun) => Promise<boolean>;
}) {
  let newest = 0;
  let trailing: RefreshBatch | undefined;
  /** False once a newer full refresh owns publication. */
  const isCurrent = (generation: number): boolean => !options.isStopped() && generation === newest;

  const enqueue = createScopeCheckQueue(async (batch: RefreshBatch) => {
    trailing = undefined;
    const current = () => (batch.generation === undefined ? !options.isStopped() : isCurrent(batch.generation));
    batch.published = current() && (await options.run({ only: batch.only, isCurrent: current }));
  });

  /**
   * Refreshes the shared builds and resolves to whether the run that served this request published.
   * With a `generation`, does nothing once that generation is replaced.
   */
  const refresh = async (generation?: number, only?: 'native'): Promise<boolean> => {
    if (options.isStopped() || (generation !== undefined && !isCurrent(generation))) return false;
    // A native-only refresh cannot stand in for a full one, so it replaces no generation.
    if (generation === undefined && only === undefined) newest += 1;
    if (trailing === undefined) trailing = { only, generation, published: false };
    else {
      if (only === undefined) trailing.only = undefined;
      // A fenced request that gets here holds the newest generation.
      if (trailing.generation !== undefined) trailing.generation = generation;
    }
    const batch = trailing;
    await enqueue(batch);
    return batch.published;
  };

  return {
    isCurrent,
    /** Starts a generation for a caller that retries its own refresh, replacing any earlier one. */
    startGeneration: (): number => ++newest,
    refresh,
  };
}
