/**
 * The update a background sync staged but nobody applied yet. The host keeps serving the build it
 * started with; the owner applies the staged one from the client, or the next server start does.
 */
export interface StagedUpdate {
  /** Whether the last sync prepared something other than what this host serves. */
  readonly available: boolean;
  /** Compares the current pointer with what this host serves. */
  check(): Promise<void>;
  /** Records that this host now serves what the pointer names. */
  markApplied(): Promise<void>;
  /** Applies the staged update; concurrent callers share one run. */
  apply(): Promise<void>;
}

export interface StagedUpdateOptions {
  /** The current pointer's content signature, which a sync that changed nothing leaves alone. */
  readSignature: () => Promise<string | undefined>;
  /** Reloads the live scopes from the current pointer. */
  reload: () => Promise<void>;
  /** Tells connected clients that `available` changed. */
  onChange: () => void;
}

export function createStagedUpdate(options: StagedUpdateOptions): StagedUpdate {
  let served: string | undefined;
  let available = false;
  let applying: Promise<void> | undefined;
  const set = (next: boolean): void => {
    if (available === next) return;
    available = next;
    options.onChange();
  };
  const run = async (): Promise<void> => {
    // Captured first: a sync that finishes during the reload stays available.
    const signature = await options.readSignature();
    await options.reload();
    served = signature;
    set((await options.readSignature()) !== served);
  };
  return {
    get available() {
      return available;
    },
    async check() {
      const signature = await options.readSignature();
      set(signature !== undefined && signature !== served);
    },
    async markApplied() {
      served = await options.readSignature();
      set(false);
    },
    apply() {
      applying ??= run().finally(() => {
        applying = undefined;
      });
      return applying;
    },
  };
}
