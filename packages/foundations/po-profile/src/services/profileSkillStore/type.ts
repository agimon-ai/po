import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export interface ProfileSkill {
  readonly name: string;
  readonly description: string;
  /** Absolute path of the SKILL.md, the file the agent opens. */
  readonly path: string;
  /** SHA-256 of the file text. Pass it back to change or remove the skill. */
  readonly revision: string;
}

export interface ProfileSkillStore {
  /** Valid skills of one profile, by name. A missing folder is an empty list. */
  list(profile: string): Promise<ProfileSkill[]>;
  /** The file text, or undefined when the skill does not exist. */
  read(profile: string, name: string): Promise<string | undefined>;
  /**
   * Writes the whole SKILL.md. Omit `expectedRevision` only to create: an existing skill is then refused,
   * as is any revision that is not the current one.
   */
  write(profile: string, name: string, text: string, expectedRevision?: string): Promise<ProfileSkill>;
  remove(profile: string, name: string, expectedRevision: string): Promise<void>;
  /** Called with the profile after each successful write or remove in this process. */
  subscribe(listener: (profile: string) => void): () => void;
}

export interface ProfileSkillStoreOptions {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** Absolute `<Po home>/profile-skills`. */
  readonly directory: string;
  readonly context: Parameters<FileSystem['readTextFile']>[1];
}
