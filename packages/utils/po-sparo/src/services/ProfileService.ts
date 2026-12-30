import { FULL_PROFILE } from '../constants/index.js';
import { SparoError } from '../dataTypes/sparoErrors.js';
import { ProfileName, SparsePolicy, type SparsePolicyType } from '../schemas/SparsePolicy.js';
import { SparseProfile, ConeFolder } from '../schemas/SparseProfile.js';
import type { SparoPlan } from '../types/index.js';
import type { GitClient } from './GitClient.js';

export function profilePath(profile: string, policy: SparsePolicyType): string {
  return SparsePolicy.parse(policy).profilePattern.replaceAll('{profile}', ProfileName.parse(profile));
}

/** Parents of an excluded folder are also excluded: cone mode would expose their children. */
export function isExcludedFolder(folder: string, policy: SparsePolicyType): boolean {
  return policy.excludeFolders.some(
    (excluded) => folder === excluded || folder.startsWith(`${excluded}/`) || excluded.startsWith(`${folder}/`),
  );
}

export function buildCone(folders: readonly string[]): string[] {
  const sorted = [...new Set(folders)].sort();
  return sorted.filter((folder) => !sorted.some((other) => other !== folder && folder.startsWith(`${other}/`)));
}

/** Reads committed profiles, even if their files are outside the working cone. */
export class ProfileService {
  private readonly policy: SparsePolicyType;

  constructor(
    private readonly git: GitClient,
    policy: SparsePolicyType,
  ) {
    this.policy = SparsePolicy.parse(policy);
  }

  async list(repoRoot: string, ref: string): Promise<string[]> {
    const pattern = this.policy.profilePattern;
    const prefix = pattern.slice(0, pattern.indexOf('{profile}'));
    const folder = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) || '.' : '.';
    const expression = new RegExp(
      `^${pattern
        .split('{profile}')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('([A-Za-z0-9][A-Za-z0-9_-]*)')}$`,
      'u',
    );
    const files = await this.git.listFiles(repoRoot, ref, folder);
    const profiles = files.flatMap((file) => {
      const match = expression.exec(file);
      const name = match?.[1];
      return name && name !== FULL_PROFILE && match.slice(1).every((part) => part === name) ? [name] : [];
    });
    return [FULL_PROFILE, ...new Set(profiles.sort())];
  }

  async plan(repoRoot: string, ref: string, profile: string, extraFolders: readonly string[] = []): Promise<SparoPlan> {
    ProfileName.parse(profile);
    const extras = extraFolders.map((folder) => ConeFolder.parse(folder));
    if (profile === FULL_PROFILE) return { profile, full: true, coneFolders: [] };
    const file = profilePath(profile, this.policy);
    const content = await this.git.showFile(repoRoot, ref, file);
    if (content === undefined)
      throw new SparoError({
        code: 'PROFILE_NOT_FOUND',
        message: `No sparse profile "${profile}" at ${ref}:${file}. Run sparo profiles to list them.`,
      });
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch (error) {
      throw new SparoError({ code: 'INVALID_PROFILE', message: `${file} is not valid JSON`, cause: error });
    }
    const parsed = SparseProfile.safeParse(raw);
    if (!parsed.success)
      throw new SparoError({
        code: 'INVALID_PROFILE',
        message: `${file}: ${parsed.error.message}`,
        cause: parsed.error,
      });
    return {
      profile,
      full: false,
      coneFolders: buildCone(
        [...this.policy.baseFolders, ...parsed.data.includeFolders, ...extras].filter(
          (folder) => !isExcludedFolder(folder, this.policy),
        ),
      ),
    };
  }
}
