import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export interface ProfileScript {
  readonly name: string;
  /** SHA-256 of the file text. Pass it back to replace or remove the script. */
  readonly revision: string;
}

/** A script one session saved and nobody has promoted yet. */
export interface PendingProfileScript extends ProfileScript {
  readonly session: string;
}

/** Where a script lives: the profile's permanent folder, or one session's pending folder. */
export interface ProfileScriptPlace {
  readonly profile: string;
  /** Set for a pending script; omit for a permanent one. */
  readonly session?: string;
}

export interface ProfileScriptStore {
  /** Root of all profile scripts, protected even when no profile is selected. */
  readonly directory: string;
  /** Absolute folder of one place's scripts, registered with code mode as `profile/<name>`. */
  folder(place: ProfileScriptPlace): string;
  /** Scripts in one place, by name. A missing folder is an empty list. */
  list(place: ProfileScriptPlace): Promise<ProfileScript[]>;
  /** Every pending script of the profile, closed sessions included. */
  pending(profile: string): Promise<PendingProfileScript[]>;
  /** The script text, or undefined when it does not exist. An oversized file is an error, never absent. */
  read(place: ProfileScriptPlace, name: string): Promise<string | undefined>;
  /** Omit `expectedRevision` only to create. The optional guard runs inside the queue immediately before writing. */
  write(
    place: ProfileScriptPlace,
    name: string,
    code: string,
    expectedRevision?: string,
    beforeMutation?: () => void,
  ): Promise<ProfileScript>;
  /** Cancellation and the optional lifetime guard are checked inside the queue immediately before removal. */
  remove(
    place: ProfileScriptPlace,
    name: string,
    expectedRevision: string,
    signal?: AbortSignal,
    beforeMutation?: () => void,
  ): Promise<void>;
  /**
   * Publishes a pending script as permanent. Both revisions must still match what was reviewed; `permanentRevision`
   * null means no permanent script of that name may exist. The permanent file is written before the pending one is
   * removed, so a failed cleanup leaves the pending copy and reports it. Cancellation is checked just before
   * publication; once published, cleanup completes even if the signal aborts.
   */
  promote(
    input: {
      readonly profile: string;
      readonly session: string;
      readonly name: string;
      readonly pendingRevision: string;
      readonly permanentRevision: string | null;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly script: ProfileScript; readonly pendingRemoved: boolean }>;
}

export interface ProfileScriptStoreOptions {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** Absolute `<Po home>/profile-scripts`. */
  readonly directory: string;
  readonly context: Parameters<FileSystem['readTextFile']>[1];
}
