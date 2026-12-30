import { parse } from 'yaml';

import type { PoCodemodeLink, PoSkillRelation } from '../../schemas/headless';

type Attributes = Record<string, unknown>;

/** A skill that can point at, or be pointed at by, another skill. */
export interface SkillRelationDescriptor {
  readonly name: string;
  readonly path: string;
  readonly relations?: readonly PoSkillRelation[];
  /** Literal targets: relative SKILL.md links, or `@skill:<name>`. */
  readonly skillLinks?: readonly string[];
  readonly diagnostics?: readonly string[];
}

function isAttributes(value: unknown): value is Attributes {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Splits a resource file into its parsed YAML frontmatter and the body after it. */
export function splitFrontmatter(content: string): { attributes: Attributes; body: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error('Resource is missing YAML frontmatter');
  return { attributes: parse(match[1]!) as Attributes, body: match[2] ?? '' };
}

/** Frontmatter relations and literal skill and code-mode links. Parsed once from text already read; links are data, never filesystem reads. */
export function parseSkillRelations(content: string): {
  attributes: Attributes;
  relations: PoSkillRelation[];
  skillLinks: string[];
  codemodeLinks: PoCodemodeLink[];
  diagnostics: string[];
} {
  const diagnostics: string[] = [];
  let attributes: Attributes = {};
  let body = content;
  try {
    const parsed = splitFrontmatter(content);
    if (!isAttributes(parsed.attributes)) throw new Error('Frontmatter must be an object');
    attributes = parsed.attributes;
    body = parsed.body;
  } catch (error) {
    diagnostics.push(`Malformed frontmatter: ${error instanceof Error ? error.message : String(error)}`);
  }
  const relations: PoSkillRelation[] = [];
  if (attributes.relations !== undefined) {
    if (!Array.isArray(attributes.relations)) diagnostics.push('Malformed relations: expected a list');
    else
      for (const relation of attributes.relations) {
        if (
          !isAttributes(relation) ||
          !['requires', 'references'].includes(String(relation.kind)) ||
          typeof relation.skill !== 'string' ||
          !relation.skill.trim()
        ) {
          diagnostics.push('Malformed relation: expected kind and skill');
          continue;
        }
        const skill = relation.skill.trim();
        if (!relations.some((previous) => previous.skill === skill && previous.kind === relation.kind))
          relations.push({ kind: relation.kind as PoSkillRelation['kind'], skill, evidence: 'frontmatter' });
      }
  }
  const skillLinks = [
    ...new Set([
      ...[...body.matchAll(/\[[^\]\n]*\]\(<?([^\s)<>]*SKILL\.md(?:[?#][^\s)<>]*)?)>?(?:\s+"[^"]*")?\)/gu)].map(
        (match) => match[1]!.split(/[?#]/u)[0]!,
      ),
      // `@skill:<name>` names a skill without a path, for plugin skills that cannot know where another is installed.
      ...[...body.matchAll(/(?<![\w@])@skill:([a-z0-9][a-z0-9-]*)/gu)].map((match) => `@skill:${match[1]!}`),
    ]),
  ];
  // `@codemode:<ns>` or `@codemode:<ns>.<member>` points at a namespace another plugin may provide.
  const codemodeLinks: PoCodemodeLink[] = [];
  for (const [, namespace, member] of body.matchAll(/(?<![\w@])@codemode:([A-Za-z][\w-]*)(?:\.([A-Za-z_$][\w$]*))?/gu))
    if (!codemodeLinks.some((link) => link.namespace === namespace && link.member === member))
      codemodeLinks.push({ namespace: namespace!, ...(member ? { member } : {}), evidence: 'link' });
  return { attributes, relations, skillLinks, codemodeLinks, diagnostics };
}

/** Lexical, separator-neutral path normalization, so path identity needs no host path module. */
function normalizePath(value: string): string {
  const unified = value.replace(/\\/gu, '/');
  const root = /^(?:[A-Za-z]:)?\//u.exec(unified)?.[0] ?? '';
  const segments: string[] = [];
  for (const segment of unified.slice(root.length).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..' && segments.length && segments[segments.length - 1] !== '..') segments.pop();
    else if (segment !== '..' || !root) segments.push(segment);
  }
  return root + segments.join('/');
}

function linkedPath(from: string, link: string): string {
  const decoded = decodeURIComponent(link);
  if (/^(?:[A-Za-z]:)?[\\/]/u.test(decoded)) return normalizePath(decoded);
  return normalizePath(`${from.replace(/[\\/][^\\/]*$/u, '')}/${decoded}`);
}

/** Make one lookup for the admitted targets. Resolving a single declaration never walks its siblings. */
export function skillRelationIndex(resources: readonly Pick<SkillRelationDescriptor, 'name' | 'path'>[]) {
  const byPath = new Map(resources.map((resource) => [normalizePath(resource.path), resource]));
  const byName = new Map(resources.map((resource) => [resource.name, resource]));
  return <T extends SkillRelationDescriptor>(resource: T) => {
    const relations = (resource.relations ?? []).filter((relation) => relation.evidence !== 'link');
    const diagnostics = (resource.diagnostics ?? []).filter(
      (message) => !message.startsWith('Unresolved skill') && !message.startsWith('Skill relation cycle:'),
    );
    // A link to a target declared conditional is expected to be missing in some sessions.
    const conditional = new Set(relations.filter((relation) => relation.conditional).map(({ skill }) => skill));
    for (const link of resource.skillLinks ?? []) {
      let target: SkillRelationDescriptor | undefined;
      try {
        target = link.startsWith('@skill:')
          ? byName.get(link.slice('@skill:'.length))
          : byPath.get(linkedPath(resource.path, link));
      } catch {
        /* Invalid URI remains unresolved. */
      }
      if (!target) {
        if (!(link.startsWith('@skill:') && conditional.has(link.slice('@skill:'.length))))
          diagnostics.push(`Unresolved skill link: ${link}`);
      } else if (!relations.some((relation) => relation.skill === target.name))
        relations.push({ kind: 'references', skill: target.name, evidence: 'link' });
    }
    for (const relation of relations) {
      if (!relation.conditional && !byName.has(relation.skill))
        diagnostics.push(`Unresolved skill target: ${relation.skill}`);
    }
    return { ...resource, relations, diagnostics };
  };
}

/** Resolve only against already admitted descriptors, including other plugins. */
export function resolveSkillRelations<T extends SkillRelationDescriptor>(
  resources: readonly T[],
): (T & { relations: PoSkillRelation[]; diagnostics: string[] })[] {
  const resolve = skillRelationIndex(resources);
  const resolved = resources.map((resource) => resolve(resource));
  const targets = new Map(resolved.map((resource) => [resource.name, resource]));
  for (const resource of resolved) {
    const visited = new Set<string>();
    const reachesSelf = (name: string): boolean => {
      if (name === resource.name) return true;
      if (visited.has(name)) return false;
      visited.add(name);
      return targets.get(name)?.relations.some((relation) => reachesSelf(relation.skill)) ?? false;
    };
    if (resource.relations.some((relation) => reachesSelf(relation.skill)))
      resource.diagnostics.push(`Skill relation cycle: ${resource.name}`);
  }
  return resolved;
}
