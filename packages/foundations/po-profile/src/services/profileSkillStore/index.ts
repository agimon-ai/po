import {
  createSerialRunner,
  FileTooLargeError,
  getOrThrow,
  readBoundedFile,
  removePath,
  writeFileAtomic,
} from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import {
  PROFILE_SKILL_FILE,
  PROFILE_SKILL_FILE_MAX,
  PROFILE_SKILL_NAME_PATTERN,
  PROFILE_SKILL_STORE_SERVICE,
} from '../../constants/profileSkills';
import type { ProfileSkill, ProfileSkillStore, ProfileSkillStoreOptions } from './type';

export type { ProfileSkill, ProfileSkillStore, ProfileSkillStoreOptions } from './type';

/** SHA-256 hex through Web Crypto, so the edge computes the same revision. */
export async function skillRevision(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The SKILL.md Po writes. The description is a JSON string, which YAML reads as a double-quoted scalar. */
export function formatProfileSkill(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
}

/** Name and description from frontmatter, or undefined when either is missing. Reads only the two keys Po writes. */
function parseFrontmatter(text: string): { name: string; description: string } | undefined {
  if (!text.startsWith('---\n')) return undefined;
  const end = text.indexOf('\n---', 3);
  if (end < 0) return undefined;
  const fields: Record<string, string> = {};
  for (const line of text.slice(4, end).split('\n')) {
    const match = /^(name|description):\s*(.*)$/.exec(line);
    if (!match?.[1]) continue;
    const value = (match[2] ?? '').trim();
    try {
      fields[match[1]] = value.startsWith('"') ? String(JSON.parse(value)) : value;
    } catch {
      return undefined;
    }
  }
  const { name, description } = fields;
  return name && description ? { name, description } : undefined;
}

/** A profile name is one folder: encoded so a slash cannot nest, and never `.` or `..`. */
export function profileFolder(profile: string): string {
  const folder = encodeURIComponent(profile);
  if (!profile || folder === '.' || folder === '..')
    throw new Error(`Profile ${profile} cannot hold skills or scripts.`);
  return folder;
}

function skillName(name: string): string {
  if (!PROFILE_SKILL_NAME_PATTERN.test(name))
    throw new Error('A skill name uses lowercase letters, digits and hyphens, at most 64 characters.');
  return name;
}

export function createProfileSkillStore(options: ProfileSkillStoreOptions): ProfileSkillStore {
  const { path, fs, directory, context } = options;
  const writes = createSerialRunner();
  const listeners = new Set<(profile: string) => void>();
  const folderOf = (profile: string) => path.join(directory, profileFolder(profile));
  const fileOf = (profile: string, name: string) => path.join(folderOf(profile), skillName(name), PROFILE_SKILL_FILE);

  const read = async (profile: string, name: string): Promise<string | undefined> => {
    try {
      return new TextDecoder().decode(
        await readBoundedFile(fs, fileOf(profile, name), PROFILE_SKILL_FILE_MAX, context),
      );
    } catch (error) {
      // A missing or oversized file is not a skill; other failures still surface.
      if (error instanceof FileTooLargeError) return undefined;
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'not_found')
        return undefined;
      throw error;
    }
  };

  const current = async (profile: string, name: string, expectedRevision: string | undefined) => {
    const text = await read(profile, name);
    const revision = text === undefined ? undefined : await skillRevision(text);
    if (revision !== expectedRevision)
      throw new Error(
        revision === undefined
          ? `No skill named ${name} in this profile.`
          : expectedRevision === undefined
            ? `${name} already exists. Pass its revision from listSkills to replace it.`
            : `${name} changed since it was read. List the skills again and use the new revision.`,
      );
  };

  const notify = (profile: string) => {
    for (const listener of listeners) listener(profile);
  };

  return {
    async list(profile) {
      const result = await fs.listDir(folderOf(profile), context);
      if (!result.ok && result.error.code === 'not_found') return [];
      const skills: ProfileSkill[] = [];
      for (const entry of getOrThrow(result)) {
        if (entry.kind !== 'directory' || !PROFILE_SKILL_NAME_PATTERN.test(entry.name)) continue;
        const text = await read(profile, entry.name);
        const front = text === undefined ? undefined : parseFrontmatter(text);
        // A hand-edited file whose name disagrees with its folder is skipped, never guessed.
        if (!text || front?.name !== entry.name) continue;
        skills.push({
          name: entry.name,
          description: front.description,
          path: fileOf(profile, entry.name),
          revision: await skillRevision(text),
        });
      }
      return skills.sort((a, b) => a.name.localeCompare(b.name));
    },
    read,
    write: (profile, name, text, expectedRevision) =>
      writes.forKey(profile)(async () => {
        if (text.length > PROFILE_SKILL_FILE_MAX) throw new Error('The skill is too long.');
        const front = parseFrontmatter(text);
        if (front?.name !== skillName(name)) throw new Error('The skill file needs frontmatter with its name.');
        await current(profile, name, expectedRevision);
        const file = fileOf(profile, name);
        await writeFileAtomic(fs, file, text, context, path);
        notify(profile);
        return { name, description: front.description, path: file, revision: await skillRevision(text) };
      }),
    remove: (profile, name, expectedRevision) =>
      writes.forKey(profile)(async () => {
        await current(profile, name, expectedRevision);
        await removePath(fs, path.dirname(fileOf(profile, name)), context);
        notify(profile);
      }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** One store per host, so a skill saved in one session reaches the others on this server. */
export const PROFILE_SKILL_STORE_CONTRACT = defineServiceContract<ProfileSkillStore>()(PROFILE_SKILL_STORE_SERVICE, {
  scope: 'host',
  description: 'Stores profile skills on this host.',
});
