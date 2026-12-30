import type { PluginSkillDiscovery } from '@agimon-ai/po-config/domains';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { type JsonObject, skillName, splitFrontmatter } from '@agimon-ai/po-domain/resources';
import type { Skill } from '@earendil-works/pi-coding-agent';
import { Effect, type Path } from 'effect';

import type { SkillDiscoveryError } from '../../dataTypes/skillDiscoveryErrors';
import { failure, io } from './domains';
import { within } from './grouping';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** Pi's Agent Skills limits (dist/core/skills.js MAX_NAME_LENGTH and MAX_DESCRIPTION_LENGTH). */
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const SKILL_FILE = 'SKILL.md';

/** One SKILL.md the walk found, before Pi's admission rules. */
export interface FoundSkill {
  readonly path: string;
  /** The file with symbolic links resolved, so one file reached twice loads once. */
  readonly canonical: string;
  readonly name: string;
  readonly attributes: JsonObject;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Every SKILL.md under `root`, read through the session file system.
 *
 * Mirrors po-domain's skill scan: `recursive` takes SKILL.md at any depth, `direct-children` only
 * one level down. Only internal symbolic links are followed, real directories are visited once so a cycle ends,
 * and dot entries and node_modules are skipped as Pi's loader skips them. A file whose frontmatter
 * does not parse becomes a diagnostic instead of failing the walk.
 * ponytail: `.po/skills` uses the same walk, so Pi's root-level `*.md` skills and its stop at a
 * directory holding SKILL.md are not reproduced; nor is `.gitignore`.
 */
export const walkSkills = Effect.fnUntraced(function* (
  path: Path.Path,
  fs: FileSystem,
  root: string,
  discovery: PluginSkillDiscovery,
  context: IoContext,
  signal: AbortSignal,
  diagnostics: string[],
) {
  const found: FoundSkill[] = [];
  let boundary: string | undefined;
  const visited = new Set<string>();
  const read = Effect.fnUntraced(function* (candidate: string, target: string) {
    const content = yield* io(() => fs.readTextFile(candidate, context));
    if (!content.ok) {
      diagnostics.push(`${candidate}: ${content.error.message}`);
      return;
    }
    try {
      const { attributes } = splitFrontmatter(content.value);
      found.push({ path: candidate, canonical: target, name: skillName(candidate, attributes), attributes });
    } catch (error) {
      diagnostics.push(`${candidate}: ${message(error)}`);
    }
  });
  function walk(directory: string, depth: number): Effect.Effect<void, SkillDiscoveryError> {
    return Effect.gen(function* () {
      if (signal.aborted) return yield* failure(signal.reason);
      const canonical = yield* io(() => fs.canonicalPath(directory, context));
      if (!canonical.ok) {
        if (canonical.error.code === 'not_found') return;
        return yield* failure(canonical.error);
      }
      boundary ??= canonical.value;
      if (!within(path, canonical.value, [boundary])) return;
      if (visited.has(canonical.value)) return;
      visited.add(canonical.value);
      const listed = yield* io(() => fs.listDir(directory, context));
      if (!listed.ok) {
        if (listed.error.code === 'not_found' || listed.error.code === 'not_directory') return;
        return yield* failure(listed.error);
      }
      const entries = [...listed.value].sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const candidate = path.join(directory, entry.name);
        let kind = entry.kind;
        let target = path.join(canonical.value, entry.name);
        if (kind === 'symlink') {
          const resolved = yield* io(() => fs.canonicalPath(candidate, context));
          // A broken link is skipped, as Pi and po-domain skip it.
          if (!resolved.ok || !within(path, resolved.value, [boundary])) continue;
          const info = yield* io(() => fs.fileInfo(resolved.value, context));
          if (!info.ok) continue;
          kind = info.value.kind;
          target = resolved.value;
        }
        if (kind === 'directory') {
          if (discovery === 'recursive' || depth === 0) yield* walk(candidate, depth + 1);
          continue;
        }
        if (kind !== 'file' || entry.name !== SKILL_FILE || (discovery === 'direct-children' && depth !== 1)) continue;
        yield* read(candidate, target);
      }
    });
  }
  if (path.basename(root) === SKILL_FILE) yield* read(root, root);
  else yield* walk(root, 0);
  return found;
});

/** Pi's Agent Skills name rules (dist/core/skills.js validateName). */
function nameErrors(name: string): string[] {
  const errors: string[] = [];
  if (name.length > MAX_NAME_LENGTH) errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
  if (!/^[a-z0-9-]+$/.test(name)) {
    errors.push('name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)');
  }
  if (name.startsWith('-') || name.endsWith('-')) errors.push('name must not start or end with a hyphen');
  if (name.includes('--')) errors.push('name must not contain consecutive hyphens');
  return errors;
}

/**
 * Pi's admission rules over the found files, in source order (dist/core/skills.js loadSkills and
 * loadSkillFromFile): a missing description drops the skill, an invalid name or an overlong
 * description is reported but still loads, a file reached twice loads once, and the first skill of
 * a name wins with a collision diagnostic.
 */
export function loadSkills(path: Path.Path, found: readonly FoundSkill[]): { skills: Skill[]; diagnostics: string[] } {
  const skills = new Map<string, Skill>();
  const loadedFiles = new Set<string>();
  const diagnostics: string[] = [];
  const collisions: string[] = [];
  for (const file of found) {
    const description = file.attributes.description;
    const hasDescription = typeof description === 'string' && description.trim() !== '';
    if (!hasDescription) diagnostics.push(`${file.path}: description is required`);
    else if (description.length > MAX_DESCRIPTION_LENGTH) {
      diagnostics.push(
        `${file.path}: description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`,
      );
    }
    diagnostics.push(...nameErrors(file.name).map((error) => `${file.path}: ${error}`));
    if (!hasDescription || loadedFiles.has(file.canonical)) continue;
    const existing = skills.get(file.name);
    if (existing) {
      collisions.push(`${file.path}: name "${file.name}" collision`);
      continue;
    }
    const baseDir = path.dirname(file.path);
    skills.set(file.name, {
      name: file.name,
      description,
      filePath: file.path,
      baseDir,
      sourceInfo: { path: file.path, source: 'local', scope: 'temporary', origin: 'top-level', baseDir },
      disableModelInvocation: file.attributes['disable-model-invocation'] === true,
    });
    loadedFiles.add(file.canonical);
  }
  return { skills: [...skills.values()], diagnostics: [...diagnostics, ...collisions] };
}

/** Explicit paths are scoped to the admitted working tree, including after link resolution. */
export const walkDeferredPaths = Effect.fnUntraced(function* (
  path: Path.Path,
  fs: FileSystem,
  cwd: string,
  paths: readonly string[],
  context: IoContext,
  signal: AbortSignal,
  diagnostics: string[],
) {
  const found: FoundSkill[] = [];
  if (!paths.length) return found;
  const base = yield* io(() => fs.canonicalPath(cwd, context));
  if (!base.ok) return yield* failure(base.error);
  for (const input of new Set(paths)) {
    if (signal.aborted) return yield* failure(signal.reason);
    const root = path.resolve(cwd, input);
    if (!within(path, root, [cwd])) {
      diagnostics.push(input + ': outside skill scope');
      continue;
    }
    const target = yield* io(() => fs.canonicalPath(root, context));
    if (!target.ok || !within(path, target.value, [base.value])) {
      diagnostics.push(input + ': unavailable or outside skill scope');
      continue;
    }
    found.push(...(yield* walkSkills(path, fs, target.value, 'recursive', context, signal, diagnostics)));
  }
  return found;
});
