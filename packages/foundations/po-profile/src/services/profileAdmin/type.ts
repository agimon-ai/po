import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import type { Static } from 'typebox';

import type {
  CreateProfileSchema,
  EditDefaultSchema,
  EditProfileSchema,
  MemoryWriteSchema,
  ScriptPromoteSchema,
} from '../../schemas/apiContracts';
import type {
  ManagementCatalog,
  ManagementMemoryEntry,
  ManagementMemoryPage,
  ManagementProfileDetail,
  ManagementProfileSession,
  ManagementProfileStatus,
  ManagementRevisions,
  ManagementScriptList,
  ManagementScriptPromotion,
  ManagementScriptSource,
  ManagementWake,
} from '../../types/profileManagement';
import type { ProfileActivity, CalendarRootReader, WakeRootReader } from '../profileActivity/type';
import type { ManagementInput } from '../profileManagement/type';
import type { ProfileMemoryStore } from '../profileMemoryStore/type';
import type { ProfileScriptStore } from '../profileScriptStore/type';
import type { ProfileSources, SourcePlaybook } from '../profileSources/type';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export type CreateProfileInput = Static<typeof CreateProfileSchema>;
export type EditProfileInput = Static<typeof EditProfileSchema>;
export type EditDefaultInput = Static<typeof EditDefaultSchema>;
export type MemoryWriteInput = Static<typeof MemoryWriteSchema>;
export type ScriptPromoteInput = Static<typeof ScriptPromoteSchema>;

/** Every call carries its own cancellation; the host's lifetime is added to it. */
export interface ProfileAdminCall {
  readonly signal: AbortSignal;
}

/** One write, for the host log. Never carries text, memory, secrets or paths. */
export interface ProfileAdminLogRecord {
  readonly operation: string;
  /** The plugin source that wrote, or `host` for the person's own UI and the Help agent. */
  readonly source: string;
  readonly profile?: string;
  /** `ok`, or the refusal status. */
  readonly outcome: 'ok' | number;
}

export interface ProfileAdminClient {
  list(call: ProfileAdminCall): Promise<ManagementCatalog>;
  read(name: string, call: ProfileAdminCall): Promise<ManagementProfileDetail>;
  status(name: string, call: ProfileAdminCall): Promise<ManagementProfileStatus>;
  create(input: CreateProfileInput, call: ProfileAdminCall): Promise<{ name: string }>;
  /** Several sections at once: all saved, or none. Each edit carries the revision it was read at. */
  edit(
    name: string,
    edits: readonly EditProfileInput[],
    call: ProfileAdminCall,
  ): Promise<{ revisions: ManagementRevisions }>;
  /** `expectedRevisions` refuses with 409 when the profile moved since it was reviewed. */
  delete(name: string, call: ProfileAdminCall & { expectedRevisions?: ManagementRevisions }): Promise<void>;
  setDefault(input: EditDefaultInput, call: ProfileAdminCall): Promise<{ revision: string }>;
  listMemory(
    name: string,
    options: { query?: string; cursor?: string },
    call: ProfileAdminCall,
  ): Promise<ManagementMemoryPage>;
  readMemory(name: string, id: string, call: ProfileAdminCall): Promise<ManagementMemoryEntry>;
  writeMemory(name: string, input: MemoryWriteInput, call: ProfileAdminCall): Promise<ManagementMemoryEntry>;
  forgetMemory(name: string, id: string, revision: number, call: ProfileAdminCall): Promise<void>;
  /** The raw playbook of a plugin-supplied profile, from its source. 403 when the source keeps it read-only. */
  readPlaybook(name: string, call: ProfileAdminCall): Promise<SourcePlaybook>;
  /** Saved by the profile's source, never on this host. 409 when `expectedRevision` moved; nothing is written. */
  writePlaybook(
    name: string,
    input: { readonly text: string; readonly expectedRevision: string },
    call: ProfileAdminCall,
  ): Promise<{ revision: string }>;
  /** Code-mode scripts of a profile. Only the host client may use them: a plugin never reads or publishes code. */
  listScripts(name: string, call: ProfileAdminCall): Promise<ManagementScriptList>;
  /** One script's whole code, for review. `session` names a pending one. Never runs it. */
  readScript(
    name: string,
    script: string,
    session: string | undefined,
    call: ProfileAdminCall,
  ): Promise<ManagementScriptSource>;
  promoteScript(name: string, input: ScriptPromoteInput, call: ProfileAdminCall): Promise<ManagementScriptPromotion>;
  /** Discards a pending script (with `session`) or removes a permanent one, at its reviewed revision. */
  removeScript(
    name: string,
    input: { readonly script: string; readonly session?: string; readonly revision: string },
    call: ProfileAdminCall,
  ): Promise<void>;
}

/** The `wake` block an edit writes whole: `null` removes it, and a key left out of it is removed. */
export type WakeDefaultsEdit = Extract<EditProfileInput, { section: 'settings' }>['values']['wake'];

/**
 * Wake settings of one profile, for the Help `wakeAdmin` namespace. Writes change only `wake`, through the same queue
 * and revision check as every other settings edit, so a stale read is refused with 409 and nothing is written.
 */
export interface ProfileWakeDefaults {
  /** `revision` is absent and `readOnly` true when this host may not save the profile's settings. */
  read(name: string, call: ProfileAdminCall): Promise<{ wake?: ManagementWake; revision?: string; readOnly: boolean }>;
  write(
    name: string,
    input: { readonly wake: NonNullable<WakeDefaultsEdit> | null; readonly expectedRevision: string },
    call: ProfileAdminCall,
  ): Promise<{ revision: string }>;
}

/**
 * The host's profile administration, published as `po/profile-admin`. `host` acts for the person (their UI and
 * the Help agent, which asks first); `forSource` acts for a trusted plugin and may only write memory of a
 * contributed profile its own source supplies.
 */
export interface ProfileAdmin {
  readonly host: ProfileAdminClient;
  forSource(sourceId: string): ProfileAdminClient;
  /** Acts for the person, like `host`, and touches nothing outside `wake`. */
  readonly wakeDefaults: ProfileWakeDefaults;
  /** For the host's own HTTP API: runs `operation` in the one write queue every client shares. */
  write<T>(operation: () => Promise<T>): Promise<T>;
  /** For the host's own HTTP API: a fresh management input, or the 500/503 to answer instead. */
  input(signal: AbortSignal): Promise<ManagementInput | Response>;
  readonly dependencies: ProfileAdminDependencies;
}

/** What another package uses: a plugin's attributed client, and the wake-only writer. The rest is this package's own. */
export type ProfileAdminService = Pick<ProfileAdmin, 'forSource' | 'wakeDefaults'>;

export interface TenantProfileWrites {
  /** Request-scoped reader: never cache one member's visibility on the shared admin. */
  readonly readStatus?: (name: string) => Promise<readonly ManagementProfileSession[]>;
  readonly authorize: () => Promise<Response | undefined>;
  /** Validates and saves a qualified target, or returns undefined to use local validation. */
  readonly saveQualifiedDefault?: (profile: string, save: () => Promise<Response>) => Promise<Response | undefined>;
  readonly publishRevision?: (name: string) => Promise<void>;
  readonly hasPinnedUse?: (name: string) => Promise<boolean>;
}

export interface ProfileAdminDependencies {
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly context: IoContext;
  /** The host's lifetime: ends every call when the host stops. */
  readonly signal: AbortSignal;
  readonly invocation?: typeof import('@agimon-ai/po-core/pluginAbi').PoInvocation.Service;
  readonly sourceObjectives?: Awaited<ReturnType<typeof import('../profileSources').loadSourceObjectives>>;
  readonly sources: () => ProfileSources | undefined;
  readonly activity: () => ProfileActivity | undefined;
  readonly calendar: () => CalendarRootReader | undefined;
  readonly wake?: () => WakeRootReader | undefined;
  readonly memory: () => ProfileMemoryStore | undefined;
  readonly scripts?: () => ProfileScriptStore | undefined;
  readonly log?: (record: ProfileAdminLogRecord) => void;
}
