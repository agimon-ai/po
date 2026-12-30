import type { ProfileMemoryStore } from '../profileMemoryStore/type';
import type { ProfileRuntime } from '../profileRuntime/type';
import type { ProfileScriptStore } from '../profileScriptStore/type';
import type { ProfileSkillStore } from '../profileSkillStore/type';

export interface ProfileMemoryNamespaceOptions {
  readonly store: ProfileMemoryStore;
  readonly runtime: ProfileRuntime;
  /** Live, host-owned participant lookup. Never use prompt text, cards or sender-supplied identity. */
  readonly isTrustedPerson?: (id: string) => Promise<boolean>;
  /** Owning session. A run from another session is refused. */
  readonly sessionId: string;
  /** Throws once the owning session is disposed. */
  readonly assertAvailable: () => void;
  /** Profile skills. Absent on a host without the skill store, where the skill members refuse. */
  readonly skills?: {
    readonly store: ProfileSkillStore;
    /** Skill names a save would shadow, or undefined while the session is between selections. */
    readonly taken: () => ReadonlySet<string> | undefined;
    /** Waits until this session has applied a save or forget, so the script's next call is not refused. */
    readonly settle?: () => Promise<void>;
  };
  /** Profile scripts. Absent on a host without the script store, where the script members refuse. */
  readonly scripts?: {
    readonly store: ProfileScriptStore;
    /** False when code mode dropped the local-only folder, so `profile/<name>` imports would not work. */
    readonly importable: () => boolean;
    /** This session's saved `exec-<n>` run, bounded; undefined when it does not exist. */
    readonly readSaved: (name: string) => Promise<string | undefined>;
  };
}
