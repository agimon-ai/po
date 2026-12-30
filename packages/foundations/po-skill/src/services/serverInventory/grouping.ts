import type { PluginEntry } from '@agimon-ai/po-config/domains';
import type { PoHeadlessCondition } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Skill } from '@earendil-works/pi-coding-agent';
import type { Path } from 'effect';

import type { ServerSkillGroup } from '../../types/skills';

/**
 * Each condition that activates a group: its domains, then each plugin turned on for this session only.
 * Declare one contribution per condition; the host keeps one per name once gating has run.
 */
export function groupConditions(group: ServerSkillGroup): (PoHeadlessCondition | undefined)[] {
  return [
    group.domains === undefined ? undefined : { domains: group.domains },
    // `plugins` is po-domain's session state key, spelled out so this runs on hosts with an older po-core.
    ...(group.plugins ?? []).map((plugin) => ({ state: { plugins: plugin } })),
  ];
}
/**
 * Skill paths one domain admits, or one plugin's session-only activation (`plugin`), or the repository when
 * neither is set.
 */
export interface SkillSource {
  readonly domain?: string;
  readonly plugin?: string;
  readonly paths: readonly string[];
  readonly mcpPaths: readonly string[];
}

const LOCAL_ONLY_MCP_PACKAGES = new Set([
  '@agimon-ai/po-author',
  '@agimon-ai/po-git',
  '@agimon-ai/po-goal',
  '@agimon-ai/po-help',
  '@agimon-ai/po-calendar',
  '@agimon-ai/po-user-feedback',
  '@agimon-ai/po-voice',
  '@agimon-ai/po-workflow',
]);

type IoContext = Parameters<FileSystem['readTextFile']>[1];

export async function isMcpSkillPlugin(
  path: Path.Path,
  fs: FileSystem,
  entry: PluginEntry,
  context: IoContext,
): Promise<boolean> {
  if (entry.source?.type === 'npm') return !LOCAL_ONLY_MCP_PACKAGES.has(entry.source.package);
  // A package manifest is optional for catalog plugins, but a present identity
  // that cannot be read or parsed must never make the plugin remotely eligible.
  const source = await fs.readTextFile(path.join(entry.directory, 'package.json'), context);
  if (!source.ok) return source.error.code === 'not_found';
  try {
    const manifest = JSON.parse(source.value) as unknown;
    if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return false;
    const name = (manifest as { name?: unknown }).name;
    return typeof name === 'string' && name.length > 0 && name.trim() === name && !LOCAL_ONLY_MCP_PACKAGES.has(name);
  } catch {
    return false;
  }
}

/**
 * Whether a discovered skill came from one of these paths.
 *
 * A source holds exact SKILL.md files for plugin and shared skills, but a bare
 * directory for `.po/skills`, so membership is containment rather than
 * equality.
 */
export function within(path: Path.Path, filePath: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(filePath);
  return roots.some((root) => {
    const base = path.resolve(root);
    return resolved === base || resolved.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  });
}

/**
 * One group per loaded skill, merging every source admitting that exact path.
 * MCP admission is merged separately so local-only sources cannot broaden it.
 */
export function groupSkills(
  path: Path.Path,
  skills: readonly Skill[],
  sources: readonly SkillSource[],
  key: 'paths' | 'mcpPaths',
): ServerSkillGroup[] {
  // Index the admitted paths once. Resolve ancestors of each skill rather than
  // normalizing every source path again for every skill in the workspace.
  const owners = new Map<string, number[]>();
  sources.forEach((source, index) => {
    for (const root of source[key]) {
      const base = path.resolve(root);
      const matches = owners.get(base);
      if (matches) matches.push(index);
      else owners.set(base, [index]);
    }
  });
  return skills.flatMap((skill) => {
    const matches = new Set<number>();
    let current = path.resolve(skill.filePath);
    while (true) {
      for (const index of owners.get(current) ?? []) matches.add(index);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const admitting = [...matches].sort((a, b) => a - b).map((index) => sources[index]!);
    if (admitting.length === 0) return [];
    const domains = [...new Set(admitting.flatMap((source) => (source.domain === undefined ? [] : [source.domain])))];
    const plugins = [...new Set(admitting.flatMap((source) => (source.plugin === undefined ? [] : [source.plugin])))];
    const repository = admitting.some((source) => source.domain === undefined && source.plugin === undefined);
    return [
      {
        ...(repository ? {} : { domains }),
        ...(repository || plugins.length === 0 ? {} : { plugins }),
        skills: [skill],
      },
    ];
  });
}
