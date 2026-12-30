import type { PoCodemodeRegistration, PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  createSerialRunner,
  FileTooLargeError,
  getOrThrow,
  readBoundedFile,
  removePath,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import {
  PROFILE_SCRIPT_DOMAIN,
  PROFILE_SCRIPT_EXTENSION,
  PROFILE_SCRIPT_MAX,
  PROFILE_SCRIPT_NAME_PATTERN,
  PROFILE_SCRIPT_PENDING_DIRECTORY,
  PROFILE_SCRIPT_SESSION_PATTERN,
  PROFILE_SCRIPT_STORE_SERVICE,
} from '../../constants/profileScripts';
import { profileFolder, skillRevision } from '../profileSkillStore';
import type {
  PendingProfileScript,
  ProfileScript,
  ProfileScriptPlace,
  ProfileScriptStore,
  ProfileScriptStoreOptions,
} from './type';

export type {
  PendingProfileScript,
  ProfileScript,
  ProfileScriptPlace,
  ProfileScriptStore,
  ProfileScriptStoreOptions,
} from './type';
import { ProfileScriptRefusal } from '../../dataTypes/profileScriptStoreErrors';

export function scriptName(name: string): string {
  if (!PROFILE_SCRIPT_NAME_PATTERN.test(name))
    throw new ProfileScriptRefusal({
      kind: 'invalid',
      message: 'A script name uses lowercase letters, digits and hyphens, at most 64 characters.',
    });
  return name;
}

const isNotFound = (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'not_found';

const byteLength = (text: string) => new TextEncoder().encode(text).length;

const tooLarge = (name: string) =>
  new ProfileScriptRefusal({ kind: 'invalid', message: `${name} is larger than ${PROFILE_SCRIPT_MAX} bytes.` });

function sessionFolder(session: string): string {
  if (!PROFILE_SCRIPT_SESSION_PATTERN.test(session))
    throw new ProfileScriptRefusal({ kind: 'invalid', message: 'This session cannot hold pending scripts.' });
  return session;
}

/** Registers a local-only script folder or storage boundary. Withdraws it if code mode strips either required flag. */
export function registerProfileScripts(
  codemode: PoCodemodeService,
  source: string,
  directory: string,
  boundaryOnly?: true,
): PoCodemodeRegistration | undefined {
  const registration = codemode.registerScripts(source, {
    domain: PROFILE_SCRIPT_DOMAIN,
    directory,
    localOnly: true,
    ...(boundaryOnly ? { boundaryOnly } : {}),
  });
  try {
    if (
      codemode
        .listScripts()
        .some(
          (entry) =>
            entry.domain === PROFILE_SCRIPT_DOMAIN &&
            entry.directory === directory &&
            entry.localOnly === true &&
            entry.boundaryOnly === boundaryOnly,
        )
    )
      return registration;
  } catch (error) {
    registration.dispose();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  registration.dispose();
  return undefined;
}

/** A saved `exec-<n>` run of one session, bounded; undefined when it does not exist. */
export async function readSavedRun(
  path: Path.Path,
  fs: FileSystem,
  temporaryDirectory: string,
  name: string,
  context: ProfileScriptStoreOptions['context'],
): Promise<string | undefined> {
  try {
    return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(
      await readBoundedFile(fs, path.join(temporaryDirectory, 'codemode', `${name}.ts`), PROFILE_SCRIPT_MAX, context),
    );
  } catch (error) {
    if (error instanceof FileTooLargeError) throw new Error(`${name} is too long to keep as a script.`);
    if (isNotFound(error)) return undefined;
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

/** One file per script, `<profile>/<name>.ts` or `<profile>/pending/<session>/<name>.ts`, so code mode reads each folder as it reads a domain's. */
export function createProfileScriptStore(options: ProfileScriptStoreOptions): ProfileScriptStore {
  const { path, fs, directory, context } = options;
  const writes = createSerialRunner();
  const root = (profile: string) => path.join(directory, profileFolder(profile));
  const pendingRoot = (profile: string) => path.join(root(profile), PROFILE_SCRIPT_PENDING_DIRECTORY);
  const folder = ({ profile, session }: ProfileScriptPlace) =>
    session === undefined ? root(profile) : path.join(pendingRoot(profile), sessionFolder(session));
  const fileOf = (place: ProfileScriptPlace, name: string) =>
    path.join(folder(place), `${scriptName(name)}${PROFILE_SCRIPT_EXTENSION}`);

  const read = async (place: ProfileScriptPlace, name: string): Promise<string | undefined> => {
    try {
      return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(
        await readBoundedFile(fs, fileOf(place, name), PROFILE_SCRIPT_MAX, context),
      );
    } catch (error) {
      // Oversized is an error, so a hand-edited large file is never mistaken for absent and overwritten.
      if (error instanceof FileTooLargeError) throw tooLarge(name);
      if (isNotFound(error)) return undefined;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  };

  const revisionOf = async (place: ProfileScriptPlace, name: string) => {
    const text = await read(place, name);
    return text === undefined ? undefined : skillRevision(text);
  };

  const current = async (place: ProfileScriptPlace, name: string, expectedRevision: string | undefined) => {
    const revision = await revisionOf(place, name);
    if (revision !== expectedRevision)
      throw new ProfileScriptRefusal({
        kind: revision === undefined ? 'missing' : 'conflict',
        message:
          revision === undefined
            ? `No script named ${name} here.`
            : expectedRevision === undefined
              ? `${name} already exists. Pass its revision from listScripts to replace it.`
              : `${name} changed since it was read. List the scripts again and use the new revision.`,
      });
  };

  /** Entry names of a folder; a missing folder has none. */
  const entries = async (dir: string) => {
    const result = await fs.listDir(dir, context);
    if (!result.ok && result.error.code === 'not_found') return [];
    return getOrThrow(result);
  };

  const list = async (place: ProfileScriptPlace): Promise<ProfileScript[]> => {
    const scripts: ProfileScript[] = [];
    for (const entry of await entries(folder(place))) {
      if (entry.kind !== 'file' || !entry.name.endsWith(PROFILE_SCRIPT_EXTENSION)) continue;
      const name = entry.name.slice(0, -PROFILE_SCRIPT_EXTENSION.length);
      if (!PROFILE_SCRIPT_NAME_PATTERN.test(name)) continue;
      // ponytail: an oversized hand-edited file is left out of listings; remove it on disk. Other read errors surface.
      const text = await read(place, name).catch((error: unknown) => {
        if (error instanceof ProfileScriptRefusal) return undefined;
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      });
      if (text !== undefined) scripts.push({ name, revision: await skillRevision(text) });
    }
    return scripts.sort((a, b) => a.name.localeCompare(b.name));
  };

  return {
    directory,
    folder,
    list,
    async pending(profile) {
      const found: PendingProfileScript[] = [];
      for (const entry of await entries(pendingRoot(profile))) {
        if (entry.kind !== 'directory' || !PROFILE_SCRIPT_SESSION_PATTERN.test(entry.name)) continue;
        for (const script of await list({ profile, session: entry.name }))
          found.push({ ...script, session: entry.name });
      }
      return found.sort((a, b) => a.session.localeCompare(b.session) || a.name.localeCompare(b.name));
    },
    read,
    write: (place, name, code, expectedRevision, beforeMutation) =>
      writes.forKey(place.profile)(async () => {
        if (byteLength(code) > PROFILE_SCRIPT_MAX)
          throw new ProfileScriptRefusal({ kind: 'invalid', message: 'The script is too long.' });
        await current(place, name, expectedRevision);
        beforeMutation?.();
        await writeFileAtomic(fs, fileOf(place, name), code, context, path);
        return { name, revision: await skillRevision(code) };
      }),
    remove: (place, name, expectedRevision, signal, beforeMutation) =>
      writes.forKey(place.profile)(async () => {
        await current(place, name, expectedRevision);
        signal?.throwIfAborted();
        beforeMutation?.();
        await removePath(fs, fileOf(place, name), context);
      }),
    promote: ({ profile, session, name, pendingRevision, permanentRevision }, signal) =>
      writes.forKey(profile)(async () => {
        const pending = { profile, session };
        const code = await read(pending, name);
        if (code === undefined || (await skillRevision(code)) !== pendingRevision)
          throw new ProfileScriptRefusal({
            kind: code === undefined ? 'missing' : 'conflict',
            message: `The pending ${name} changed since it was reviewed. Review it again.`,
          });
        if (((await revisionOf({ profile }, name)) ?? null) !== permanentRevision)
          throw new ProfileScriptRefusal({
            kind: 'conflict',
            message:
              permanentRevision === null
                ? `A permanent ${name} now exists. Review the replacement again.`
                : `The permanent ${name} changed since it was reviewed. Review the replacement again.`,
          });
        signal?.throwIfAborted();
        await writeFileAtomic(fs, fileOf({ profile }, name), code, context, path);
        const script = { name, revision: pendingRevision };
        try {
          await removePath(fs, fileOf(pending, name), context);
          return { script, pendingRemoved: true };
        } catch {
          // Published either way; the pending copy stays for a later discard.
          return { script, pendingRemoved: false };
        }
      }),
  };
}

/** One store per host, so a script saved in one session reaches the others on this server. */
export const PROFILE_SCRIPT_STORE_CONTRACT = defineServiceContract<ProfileScriptStore>()(PROFILE_SCRIPT_STORE_SERVICE, {
  scope: 'host',
  description: 'Stores reviewed profile codemode scripts and their pending drafts for this host.',
});
