import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';

import { MEMORY_LIMIT_DEFAULT, MEMORY_LIMIT_MAX } from '../../constants/profileMemory';
import { PROFILE_SCRIPT_DOMAIN, PROFILE_SCRIPT_FROM_PATTERN, PROFILE_SCRIPT_MAX } from '../../constants/profileScripts';
import {
  PROFILE_SKILL_BODY_MAX,
  PROFILE_SKILL_DESCRIPTION_MAX,
  PROFILE_SKILL_NAME_PATTERN,
} from '../../constants/profileSkills';
import type { ProfileMemorySelector } from '../profileMemoryStore/type';
import { scriptName } from '../profileScriptStore';
import { formatProfileSkill, skillRevision } from '../profileSkillStore';
import { redactSecrets } from '../secretRedaction';
import type { ProfileMemoryNamespaceOptions } from './type';

const DECLARATIONS = `interface MemoryHit {
  id: string;
  title: string;
  /** First 512 characters of the body; call memory.read for the rest. */
  excerpt: string;
  revision: number;
  origin: 'manual' | 'extracted';
  updatedAt: number;
}

interface MemoryEntry {
  id: string;
  title: string;
  body: string;
  revision: number;
  origin: 'manual' | 'extracted';
  createdAt: number;
  updatedAt: number;
}

interface ProfileSkill {
  name: string;
  description: string;
  /** Pass back as expectedRevision to replace or forget the skill. */
  revision: string;
}

interface ProfileScript {
  name: string;
  /** What to import: \`await import('profile/<name>')\`. */
  specifier: string;
  /** pending: saved by this session and visible only here until the person makes it permanent. */
  status: 'pending' | 'permanent';
  /** For a pending script, pass back as expectedRevision to replace or forget it. */
  revision: string;
}
/** Omitted scope selects the persona. User scope requires a trusted participant's exact short ID. */
type MemoryScope = { scope?: 'persona'; person?: never } | { scope: 'user'; person: string };

declare const memory: {
  /** Full-text search over the selected profile's memory, best match first. Plain words only; operators are literal. */
  search(input: MemoryScope & { query: string; limit?: number }): Promise<MemoryHit[]>;
  /** Newest first. Pass the previous page's nextCursor to continue. */
  list(input?: MemoryScope & { cursor?: string; limit?: number }): Promise<{ entries: MemoryHit[]; nextCursor?: string }>;
  /** The whole entry, or null when the id is not in this profile's memory. */
  read(input: MemoryScope & { id: string }): Promise<MemoryEntry | null>;
  /** Create an entry, or replace one when id is given. Pass expectedRevision from your last read to avoid overwriting a newer edit. */
  write(input: MemoryScope & { title: string; body: string; id?: string; expectedRevision?: number }): Promise<MemoryEntry>;
  /** Delete an entry. expectedRevision is required. */
  forget(input: MemoryScope & { id: string; expectedRevision: number }): Promise<{ forgotten: true }>;
  /** Skills saved in the selected persona profile. Every session that uses the profile lists them. */
  listSkills(): Promise<ProfileSkill[]>;
  /**
   * Asks the person, then saves a skill (a procedure, not a fact) in the selected persona profile. Omit
   * expectedRevision to create; pass it from listSkills to replace. Grants no tools. Main agent only.
   */
  saveSkill(input: { name: string; description: string; body: string; expectedRevision?: string }): Promise<ProfileSkill>;
  /** Removes a saved skill. No approval. Main agent only. */
  forgetSkill(input: { name: string; expectedRevision: string }): Promise<{ forgotten: true }>;
  /** Permanent scripts of the selected persona profile plus this session's pending ones; a pending script shadows a permanent one of the same name here. */
  listScripts(): Promise<ProfileScript[]>;
  /**
   * Saves a pending script at once, from \`code\` or a saved run such as \`from: 'session:exec-3'\`. No approval: only
   * this session can import it, as \`profile/<name>\`, until the person makes it permanent from the profile page.
   * Omit expectedRevision to create; pass the pending revision from listScripts to replace. Main agent only.
   */
  saveScript(input: { name: string; expectedRevision?: string } & ({ code: string; from?: never } | { from: string; code?: never })): Promise<ProfileScript>;
  /** Discards one of this session's pending scripts. Permanent scripts are removed by the person, not here. Main agent only. */
  forgetScript(input: { name: string; expectedRevision: string }): Promise<{ forgotten: true }>;
};`;

interface SkillSave {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly expectedRevision?: string;
}

function skillSave(input: unknown): SkillSave {
  const args = record(input);
  const name = text(args.name, 'name');
  if (!PROFILE_SKILL_NAME_PATTERN.test(name))
    throw new Error('A skill name uses lowercase letters, digits and hyphens, at most 64 characters.');
  const description = text(args.description, 'description').trim();
  if (!description || description.length > PROFILE_SKILL_DESCRIPTION_MAX)
    throw new Error(`A skill description needs 1 to ${PROFILE_SKILL_DESCRIPTION_MAX} characters.`);
  const body = text(args.body, 'body');
  if (!body.trim() || body.length > PROFILE_SKILL_BODY_MAX)
    throw new Error(`A skill body needs 1 to ${PROFILE_SKILL_BODY_MAX} characters.`);
  const expectedRevision =
    args.expectedRevision === undefined ? undefined : text(args.expectedRevision, 'expectedRevision');
  return { name, description, body, ...(expectedRevision === undefined ? {} : { expectedRevision }) };
}

const skillFile = (save: SkillSave) => formatProfileSkill(save.name, save.description, save.body);

const scriptEntry = (name: string, revision: string, status: 'pending' | 'permanent') => ({
  name,
  specifier: `${PROFILE_SCRIPT_DOMAIN}/${name}`,
  status,
  revision,
});

function scriptCode(code: string): string {
  if (!code.trim() || new TextEncoder().encode(code).length > PROFILE_SCRIPT_MAX)
    throw new Error(`A script needs 1 to ${PROFILE_SCRIPT_MAX} bytes.`);
  return code;
}

function invalidArgs(message: string): Error {
  return Object.assign(new Error(message), { code: 'member/invalid_args' });
}

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw invalidArgs('Memory call expects an object');
  return input as Record<string, unknown>;
}

/** A person without a scope can only mean user memory; read it that way and say so instead of failing. */
function withImpliedScope(input: unknown, warn: (message: string) => void): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const args = input as Record<string, unknown>;
  if (args.person === undefined || args.scope !== undefined) return input;
  warn("memory read person without scope as scope: 'user'. Pass scope: 'user' with person next time.");
  return { ...args, scope: 'user' };
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw invalidArgs(`Memory ${name} must be a string`);
  return value;
}

function optionalNumber(value: unknown, name: string, warn?: (message: string) => void): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    warn?.(`memory read ${name} '${value}' as the number ${value}.`);
    return Number(value);
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) throw invalidArgs(`Memory ${name} must be an integer`);
  return value;
}

/** Records one memory change in the run, so a view of the exec call can show what was remembered or forgotten. */
async function recorded<T>(run: PoCodemodeRun, name: string, input: unknown, call: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const base = {
    name,
    tool: name,
    args: typeof input === 'object' && input !== null && !Array.isArray(input) ? { ...input } : {},
  };
  try {
    const value = await call();
    run.record?.({
      ...base,
      ok: true,
      ms: Date.now() - started,
      result: { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], details: value },
    });
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run.record?.({
      ...base,
      ok: false,
      ms: Date.now() - started,
      error: message,
      result: { content: [{ type: 'text', text: message }] },
    });
    throw error instanceof Error ? error : new Error(message, { cause: error });
  }
}

export function createProfileMemoryNamespace(options: ProfileMemoryNamespaceOptions): PoCodemodeNamespace {
  const { store, runtime } = options;
  /** Resolves the selected profile for one call; `recheck` rejects results that outlived a profile switch. */
  const scoped = async <T>(
    signal: AbortSignal,
    args: Record<string, unknown>,
    operation: (profile: ProfileMemorySelector) => Promise<T>,
    recheck: boolean,
  ): Promise<T> => {
    options.assertAvailable();
    if (signal.aborted) throw new Error('Memory call was cancelled');
    if (args.scope === 'user') {
      const person = args.person;
      if (typeof person !== 'string' || !/^u-[a-f0-9]{12,64}$/.test(person))
        throw new Error('Memory participant is unavailable');
      const trusted = await options.isTrustedPerson?.(person);
      options.assertAvailable();
      if (signal.aborted) throw new Error('Memory call was cancelled');
      if (!trusted) throw new Error('Memory participant is unavailable');
      const result = await operation({ scope: 'user', key: person });
      options.assertAvailable();
      if (signal.aborted) throw new Error('Memory call was cancelled');
      if (recheck && !(await options.isTrustedPerson?.(person))) throw new Error('Memory participant is unavailable');
      options.assertAvailable();
      if (signal.aborted) throw new Error('Memory call was cancelled');
      return result;
    }
    if (args.scope !== undefined && args.scope !== 'persona')
      throw invalidArgs("Invalid memory scope: use 'persona' or 'user'");
    if (args.person !== undefined) throw invalidArgs('Memory person requires user scope');
    const before = runtime.readSelection();
    if (before.profileName === undefined)
      throw Object.assign(new Error("No profile is selected. Select a profile, or pass scope: 'user' with person."), {
        code: 'member/capability_unavailable',
      });
    const result = await operation(before.profileName);
    options.assertAvailable();
    if (signal.aborted) throw new Error('Memory call was cancelled');
    if (recheck && runtime.readSelection().generation !== before.generation)
      throw new Error('The selected profile changed during the memory call');
    return result;
  };

  const skills = () => {
    if (!options.skills) throw new Error('Profile skills are not available on this host.');
    return options.skills;
  };
  /** Persona scope only: a skill belongs to the selected profile, never to a participant. */
  const persona = (profile: ProfileMemorySelector): string => {
    if (typeof profile !== 'string') throw new Error('Skills belong to the selected persona profile.');
    return profile;
  };
  const assertFree = (name: string) => {
    const taken = skills().taken();
    if (!taken) throw new Error('The session is updating its skills. Try again.');
    if (taken.has(name)) throw new Error(`Another skill in this session is named ${name}. Choose another name.`);
  };

  const scripts = () => {
    if (!options.scripts) throw new Error('Profile scripts are not available on this host.');
    if (!options.scripts.importable()) throw new Error('Update po-codemode to use profile scripts.');
    return options.scripts;
  };

  /** The code to keep: given inline or copied from this session's saved run, with the persona's secrets redacted. */
  const scriptSource = async (args: Record<string, unknown>, env: Readonly<Record<string, string>> | undefined) => {
    if ((args.code === undefined) === (args.from === undefined))
      throw new Error("Pass either code or from, such as from: 'session:exec-3'.");
    let code: string;
    if (args.from === undefined) code = text(args.code, 'code');
    else {
      const saved = PROFILE_SCRIPT_FROM_PATTERN.exec(text(args.from, 'from'))?.[1];
      if (!saved) throw new Error("from names a saved run of this session, such as 'session:exec-3'.");
      const read = await scripts().readSaved(saved);
      if (read === undefined) throw new Error(`This session has no saved run ${saved}.`);
      code = read;
    }
    return scriptCode(redactSecrets(scriptCode(code), Object.values(env ?? {})));
  };
  const pendingPlace = (profile: string) => ({ profile, session: options.sessionId });
  // The person reviews the redacted file, the profile and the revision it replaces; replay refuses any drift.
  const saveSkillApproval: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    // A subagent or background call is refused before the person is asked, not after.
    applies(_input, context) {
      if (context?.delegated) throw new Error('Only the main agent, in the foreground, can save a skill.');
      return true;
    },
    async resolve([input]) {
      const { store: skillStore } = skills();
      const proposed = skillSave(input);
      const selection = runtime.readSelection();
      if (selection.profileName === undefined) throw new Error('No profile is selected');
      const save = skillSave({
        ...proposed,
        ...redactSecrets(
          { description: proposed.description, body: proposed.body },
          Object.values(selection.env ?? {}),
        ),
      });
      assertFree(save.name);
      const existing = await skillStore.read(selection.profileName, save.name);
      const revision = existing === undefined ? undefined : await skillRevision(existing);
      if (revision !== save.expectedRevision)
        throw new Error(
          revision === undefined
            ? `No skill named ${save.name} to replace. Omit expectedRevision to create it.`
            : `${save.name} exists at another revision. Read listSkills and pass its current revision.`,
        );
      return [{ ...save, profile: selection.profileName, fileRevision: await skillRevision(skillFile(save)) }];
    },
    describe(input, context) {
      const pinned = record(context?.arguments?.[0] ?? input);
      const save = skillSave(pinned);
      const file = skillFile(save);
      if (file.length > PO_APPROVAL_TEXT_LIMITS.content) throw new Error('The skill is too long to show in full.');
      return {
        source: 'Profile skills',
        title: `${save.expectedRevision === undefined ? 'Save' : 'Replace'} skill: ${save.name}`,
        summary:
          'Keep this skill in the profile. Every session that uses the profile lists it and can read it. It grants no tools, and can be forgotten later.',
        // safety-cap: approval card UI detail value limit
        details: [{ label: 'Profile', value: String(pinned.profile).slice(0, PO_APPROVAL_TEXT_LIMITS.value) }],
        content: file,
      };
    },
  };

  return {
    name: 'memory',
    // Profile memory, skills and scripts outlive the session, so saving and forgetting write.
    access: {
      caller: 'main',
      childScope: 'session-only',
      effect: 'write',
      members: {
        search: { effect: 'read', forkReadonly: true as const },
        list: { effect: 'read', forkReadonly: true as const },
        read: { effect: 'read', forkReadonly: true as const },
        listSkills: { effect: 'read', forkReadonly: true as const },
        listScripts: { effect: 'read', forkReadonly: true as const },
      },
    },
    summary: `Search and curate persona memory (default) or an explicit trusted participant's user memory (full-text search, ${MEMORY_LIMIT_DEFAULT} results by default, ${MEMORY_LIMIT_MAX} at most), keep approved skills, and save code-mode scripts for the persona profile. Persona scope requires a selected profile.`,
    declarations: DECLARATIONS,
    portable: true,
    approval: { saveSkill: saveSkillApproval },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Memory belongs to another session');
      const caller: string | undefined = run.caller;
      const isForkReadonly = caller === 'fork-readonly';
      const lifetime = new AbortController();
      if (isForkReadonly) run.onDispose(() => lifetime.abort(new Error('Memory call was cancelled')));
      const signal = isForkReadonly ? AbortSignal.any([run.signal, lifetime.signal]) : run.signal;
      const readMembers = {
        search: async (input: unknown) => {
          const args = record(input);
          return scoped(
            signal,
            args,
            (profile) => store.search(profile, text(args.query, 'query'), optionalNumber(args.limit, 'limit')),
            true,
          );
        },
        list: async (input: unknown = {}) => {
          const args = record(input);
          const cursor = args.cursor === undefined ? undefined : text(args.cursor, 'cursor');
          return scoped(
            signal,
            args,
            (profile) => store.list(profile, { cursor, limit: optionalNumber(args.limit, 'limit') }),
            true,
          );
        },
        read: async (input: unknown) => {
          const args = record(input);
          return scoped(
            signal,
            args,
            async (profile) => (await store.read(profile, text(args.id, 'id'))) ?? null,
            true,
          );
        },
        listSkills: async () =>
          scoped(
            signal,
            {},
            async (profile) =>
              (await skills().store.list(persona(profile))).map(({ name, description, revision }) => ({
                name,
                description,
                revision,
              })),
            true,
          ),
        listScripts: async () =>
          scoped(
            signal,
            {},
            async (selected) => {
              const profile = persona(selected);
              const pending = await scripts().store.list(pendingPlace(profile));
              const shadowed = new Set(pending.map(({ name }) => name));
              const permanent = (await scripts().store.list({ profile })).filter(({ name }) => !shadowed.has(name));
              return [
                ...pending.map(({ name, revision }) => scriptEntry(name, revision, 'pending')),
                ...permanent.map(({ name, revision }) => scriptEntry(name, revision, 'permanent')),
              ].sort((a, b) => a.name.localeCompare(b.name));
            },
            true,
          ),
      };
      if (isForkReadonly) return Object.assign(Object.create(null), readMembers);
      return {
        search: readMembers.search,
        list: readMembers.list,
        read: readMembers.read,
        write: (raw: unknown) => {
          const warn = (message: string) => run.note?.(message);
          const input = withImpliedScope(raw, warn);
          // Match extraction's known selected-persona env redaction, including activity args.
          const safeInput =
            typeof input === 'object' &&
            input !== null &&
            !Array.isArray(input) &&
            'scope' in input &&
            input.scope === 'user'
              ? {
                  ...input,
                  ...redactSecrets(
                    {
                      title: 'title' in input ? input.title : undefined,
                      body: 'body' in input ? input.body : undefined,
                    },
                    Object.values(runtime.readSelection().env ?? {}),
                  ),
                }
              : input;
          return recorded(run, 'memory.write', safeInput, async () => {
            const args = record(safeInput);
            return scoped(
              run.signal,
              args,
              (profile) =>
                store.write(profile, {
                  title: text(args.title, 'title'),
                  body: text(args.body, 'body'),
                  ...(args.id === undefined ? {} : { id: text(args.id, 'id') }),
                  ...(args.expectedRevision === undefined
                    ? {}
                    : { expectedRevision: optionalNumber(args.expectedRevision, 'expectedRevision', warn) }),
                }),
              false,
            );
          });
        },
        forget: (raw: unknown) => {
          const warn = (message: string) => run.note?.(message);
          const input = withImpliedScope(raw, warn);
          return recorded(run, 'memory.forget', input, async () => {
            const args = record(input);
            const expectedRevision = optionalNumber(args.expectedRevision, 'expectedRevision', warn);
            if (expectedRevision === undefined)
              throw invalidArgs('Memory expectedRevision is required; read the entry first and pass its revision.');
            return scoped(
              run.signal,
              args,
              async (profile) => {
                await store.forget(profile, text(args.id, 'id'), expectedRevision);
                return { forgotten: true as const };
              },
              false,
            );
          });
        },
        listSkills: readMembers.listSkills,
        saveSkill: (input: unknown) =>
          recorded(run, 'memory.saveSkill', input, async () => {
            if (run.caller !== 'main') throw new Error('Only the main agent can save a skill.');
            if (!run.approvedCall) throw new Error('A skill is saved only after the person approves it.');
            const pinned = record(input);
            const save = skillSave(pinned);
            const file = skillFile(save);
            return scoped(
              run.signal,
              {},
              async (selected) => {
                const profile = persona(selected);
                if (pinned.profile !== profile)
                  throw new Error('The selected profile changed after the person approved. Nothing was saved.');
                if (pinned.fileRevision !== (await skillRevision(file)))
                  throw new Error('The skill differs from what the person approved. Nothing was saved.');
                assertFree(save.name);
                const saved = await skills().store.write(profile, save.name, file, save.expectedRevision);
                await skills().settle?.();
                return { name: saved.name, description: saved.description, revision: saved.revision };
              },
              false,
            );
          }),
        forgetSkill: (input: unknown) =>
          recorded(run, 'memory.forgetSkill', input, async () => {
            if (run.caller !== 'main') throw new Error('Only the main agent can forget a skill.');
            const args = record(input);
            const name = text(args.name, 'name');
            const expectedRevision = text(args.expectedRevision, 'expectedRevision');
            return scoped(
              run.signal,
              {},
              async (profile) => {
                await skills().store.remove(persona(profile), name, expectedRevision);
                await skills().settle?.();
                return { forgotten: true as const };
              },
              false,
            );
          }),
        listScripts: readMembers.listScripts,
        saveScript: (input: unknown) => {
          // Never put inline source (including secrets) in run activity arguments.
          const args = record(input);
          const metadata = { name: args.name, from: args.from, expectedRevision: args.expectedRevision };
          const selection = runtime.readSelection();
          const env = { ...selection.env };
          const beforeMutation = () => {
            options.assertAvailable();
            if (run.signal.aborted) throw new Error('Memory call was cancelled');
            if (runtime.readSelection().generation !== selection.generation)
              throw new Error('The selected profile changed during the memory call');
            scripts();
          };
          return recorded(run, 'memory.saveScript', metadata, async () => {
            if (run.caller !== 'main') throw new Error('Only the main agent can save a script.');
            const args = record(input);
            const name = scriptName(text(args.name, 'name'));
            const expectedRevision =
              args.expectedRevision === undefined ? undefined : text(args.expectedRevision, 'expectedRevision');
            return scoped(
              run.signal,
              {},
              async (selected) => {
                const profile = persona(selected);
                const code = await scriptSource(args, env);
                beforeMutation();
                const saved = await scripts().store.write(
                  pendingPlace(profile),
                  name,
                  code,
                  expectedRevision,
                  beforeMutation,
                );
                return scriptEntry(saved.name, saved.revision, 'pending');
              },
              false,
            );
          });
        },
        forgetScript: (input: unknown) =>
          recorded(run, 'memory.forgetScript', input, async () => {
            const selection = runtime.readSelection();
            const beforeMutation = () => {
              options.assertAvailable();
              if (run.signal.aborted) throw new Error('Memory call was cancelled');
              if (runtime.readSelection().generation !== selection.generation)
                throw new Error('The selected profile changed during the memory call');
              scripts();
            };
            if (run.caller !== 'main') throw new Error('Only the main agent can forget a script.');
            const args = record(input);
            const name = text(args.name, 'name');
            const expectedRevision = text(args.expectedRevision, 'expectedRevision');
            return scoped(
              run.signal,
              {},
              async (profile) => {
                const place = pendingPlace(persona(profile));
                if ((await scripts().store.read(place, name)) === undefined)
                  throw new Error(
                    `${name} is not one of this session's pending scripts. The person removes permanent scripts from the profile page.`,
                  );
                await scripts().store.remove(place, name, expectedRevision, run.signal, beforeMutation);
                return { forgotten: true as const };
              },
              false,
            );
          }),
      };
    },
  };
}
