import { ArtifactAccessError, createArtifactText, validateArtifactRead } from '@agimon-ai/po-artifact/artifactFiles';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { Schema } from 'effect';
import { Liquid } from 'liquidjs';
import { minimatch } from 'minimatch';
import { parse } from 'yaml';

import { SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY } from '../../constants/scaffold';
import { ScaffoldCodedError } from '../../dataTypes/ScaffoldCodedError';
import {
  parseScaffoldVariables,
  scaffoldConfigSchema,
  type ScaffoldTemplateDefinition as TemplateDefinition,
} from '../../schemas/scaffoldInputs';
import type {
  ScaffoldAddInput,
  ScaffoldDestination,
  ScaffoldErrorCode,
  ScaffoldFile,
  ScaffoldPlanInput,
  ScaffoldPreview,
  ScaffoldResult,
  ScaffoldSetView,
  ScaffoldTemplate,
  ScaffoldTemplateDestination,
  ScaffoldTemplateMatch,
  ScaffoldVariables,
} from '../../types/scaffold';
import type { ScaffoldTemplates, ScaffoldTemplatesOptions } from './type';

/**
 * Renders one template set's scaffold.yaml templates into the session checkout,
 * or with `destination: 'artifact'` into the session artifact folder.
 *
 * DESIGN PATTERNS:
 * - Strings and patterns only: Liquid for content and paths, Effect Schema for the
 *   declared variable schema, the injected `po/fs` for writes. No Node
 *   filesystem and no scaffold CLI, so the same code runs on the edge.
 * - Every file renders, and every target is checked against its destination,
 *   before the first write, so one bad target leaves both roots untouched.
 * - A set's own writer, when it has one, replaces the text-file writer; it
 *   writes only into the checkout.
 *
 * AVOID:
 * - Overwriting. `create` refuses an existing project folder (or, without
 *   one, any existing file) and `add` skips files that already exist.
 */

export type ScaffoldConfig = typeof scaffoldConfigSchema.Type;
type TemplateConfig = ScaffoldConfig;
interface PlannedFile {
  readonly source: string;
  /** Workspace-relative POSIX path. */
  readonly target: string;
}

interface Plan<D extends ScaffoldTemplateDestination = ScaffoldDestination> {
  readonly operation: 'create' | 'add';
  readonly destination: D;
  readonly projectPath: string;
  readonly variables: ScaffoldVariables;
  readonly files: readonly PlannedFile[];
  readonly instruction: string;
}

const DEFAULT_DESTINATIONS: readonly ScaffoldTemplateDestination[] = ['workspace', 'artifact'];
const EMPTY_NAME = 'The name must contain at least one letter or number.';
const FORBIDDEN_LIQUID_TAGS = ['include', 'render', 'layout'] as const;

export function mapConfinedError(error: unknown, fallback: ScaffoldErrorCode = 'scaffold_failed'): ScaffoldCodedError {
  if (error instanceof ScaffoldCodedError) return error;
  const status =
    error instanceof ArtifactAccessError
      ? error.status
      : typeof (error as { status?: unknown })?.status === 'number'
        ? (error as { status: number }).status
        : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (status === 503) {
    const withGuidance = message.includes(SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY)
      ? message
      : `${message} ${SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY}`;
    return new ScaffoldCodedError({
      code: 'scaffold_destination_unavailable',
      detail: withGuidance,
      cause: error,
      status: 503,
    });
  }
  if (status === 409) {
    return new ScaffoldCodedError({ code: 'scaffold_target_exists', detail: message, cause: error, status: 409 });
  }
  if (status === 400 || status === 403 || status === 404) {
    return new ScaffoldCodedError({ code: 'scaffold_path_invalid', detail: message, cause: error, status });
  }
  return new ScaffoldCodedError({ code: fallback, detail: message, cause: error });
}

/**
 * Splits camel case and any separator, so every case filter agrees on the words. Letters and numbers of any
 * script are kept, so a Chinese or Vietnamese title still names a file; ASCII input gives what it always gave.
 */
function words(value: unknown): string[] {
  return String(value)
    .normalize('NFC')
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

const capitalize = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

export function createLiquid(): Liquid {
  const liquid = new Liquid({ strictFilters: true, strictVariables: true });
  for (const tag of FORBIDDEN_LIQUID_TAGS) {
    liquid.registerTag(tag, {
      parse() {
        throw new ScaffoldCodedError({
          code: 'scaffold_render_failed',
          detail: `Liquid tag "${tag}" is forbidden in scaffold templates.`,
        });
      },
      render() {
        throw new ScaffoldCodedError({
          code: 'scaffold_render_failed',
          detail: `Liquid tag "${tag}" is forbidden in scaffold templates.`,
        });
      },
    });
  }
  liquid.registerFilter('camelCase', (value: unknown) =>
    words(value)
      .map((word, index) => (index === 0 ? word : capitalize(word)))
      .join(''),
  );
  liquid.registerFilter('pascalCase', (value: unknown) => words(value).map(capitalize).join(''));
  liquid.registerFilter('kebabCase', (value: unknown) => words(value).join('-'));
  liquid.registerFilter('snakeCase', (value: unknown) => words(value).join('_'));
  liquid.registerFilter('upperCase', (value: unknown) => words(value).join('_').toUpperCase());
  liquid.registerFilter('upper', (value: unknown) => String(value).toUpperCase());
  return liquid;
}

/** Validates Liquid syntax and rejects forbidden filesystem-backed tags at parse time. */
export function parseLiquidTemplate(text: string): void {
  createLiquid().parse(text);
}

/** A workspace-relative POSIX path that cannot leave the checkout. Strict refuses backslashes instead of converting them. */
export function safeRelative(value: string, label: string, strict = false): string {
  if (strict && value.includes('\\')) throw new Error(`${label} "${value}" must use forward slashes.`);
  // Refused as written, before normalizing can fold `a/../b` into something that looks harmless.
  if (value.split(/[\\/]/u).some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`${label} "${value}" must be a relative path inside the workspace.`);
  }
  const normalized = value.replace(/[\\/]+/gu, '/').replace(/\/+$/u, '');
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    /^[a-z]:/iu.test(normalized) ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('\0')
  ) {
    throw new Error(`${label} "${value}" must be a relative path inside the workspace.`);
  }
  return normalized;
}

/** A folder inside the workspace, where `.` is the workspace root itself; files may not be `.`. */
function safeFolder(value: string, label: string, strict = false): string {
  return value === '.' ? '.' : safeRelative(value, label, strict);
}

/** `src->target?key=value&key=value`, as scaffold.yaml declares an include. */
export function parseInclude(entry: string): { source: string; target: string; conditions: Record<string, string> } {
  const [pathPart = '', query] = entry.split('?');
  const conditions: Record<string, string> = {};
  for (const pair of query?.split('&') ?? []) {
    const [key, value] = pair.split('=');
    if (key && value) conditions[key.trim()] = value.trim();
  }
  const [source = '', target = source] = pathPart.split('->').map((part) => part.trim());
  return { source, target, conditions };
}

/** Every template file a parsed scaffold.yaml includes, relative to the set root. */
export function scaffoldIncludeSources(config: ScaffoldConfig): string[] {
  const definitions = [...config.boilerplate, ...config.features];
  return [
    ...new Set(definitions.flatMap((definition) => definition.includes.map((entry) => parseInclude(entry).source))),
  ];
}
function toTemplate(kind: ScaffoldTemplate['kind'], definition: TemplateDefinition): ScaffoldTemplate {
  return {
    name: definition.name,
    kind,
    description: definition.description,
    ...(definition.targetFolder === undefined ? {} : { targetFolder: definition.targetFolder }),
    variablesSchema: definition.variables_schema,
    ...(definition.patterns.length === 0 ? {} : { patterns: definition.patterns }),
    ...(definition.destinations === undefined ? {} : { destinations: definition.destinations }),
    ...(definition.replaces === undefined ? {} : { replaces: definition.replaces }),
    fileCount: definition.includes.length,
  };
}

export { isSpaceEligibleTemplate } from '../../types/scaffold';

/** A set's scaffold.yaml as text; a source that answers with bytes is refused. */
export function scaffoldYamlText(value: string | Uint8Array, source: string): string {
  if (typeof value !== 'string') throw new Error(`${source} has a scaffold.yaml that is not text.`);
  return value;
}

/** Parses a set's scaffold.yaml text; throws when it is missing or malformed. */
export function parseScaffoldConfig(text: string, source: string): ScaffoldConfig {
  if (text === '') throw new Error(`${source} has no scaffold.yaml.`);
  const parsed = Schema.decodeUnknownResult(scaffoldConfigSchema)(parse(text));
  if (parsed._tag === 'Failure') throw new Error(`${source} has an invalid scaffold.yaml: ${parsed.failure.message}`);
  return parsed.success;
}

/** The boilerplates and features a parsed scaffold.yaml declares. */
export function listScaffoldTemplates(config: ScaffoldConfig): ScaffoldTemplate[] {
  return [
    ...config.boilerplate.map((definition) => toTemplate('boilerplate', definition)),
    ...config.features.map((definition) => toTemplate('feature', definition)),
  ];
}

/**
 * Parses every executable Liquid field (`folder`, include targets, `instruction`, and text bodies)
 * in a scaffold draft at parse time so forbidden tags and syntax errors fail before approval.
 */
export function validateScaffoldDraftLiquid(config: ScaffoldConfig, files: ReadonlyMap<string, string>): void {
  const liquid = createLiquid();
  const checkedBodies = new Set<string>();
  const definitions = [...config.boilerplate, ...config.features];
  for (const definition of definitions) {
    if (definition.folder !== undefined) {
      liquid.parse(definition.folder);
    }
    if (definition.instruction !== '') {
      liquid.parse(definition.instruction);
    }
    for (const entry of definition.includes) {
      const { source, target } = parseInclude(entry);
      liquid.parse(target);
      const bodyKey = files.has(`${source}.liquid`) ? `${source}.liquid` : source;
      if (!checkedBodies.has(bodyKey)) {
        checkedBodies.add(bodyKey);
        const body = files.get(bodyKey);
        if (body !== undefined) liquid.parse(body);
      }
    }
  }
}

/**
 * The draft's first template rendered for an approval card, from `variables` or else each property's schema
 * `example`, `examples[0]` or `default`. Supports flat records or `<kind>:<name>` maps.
 * Never throws: a draft without usable variables still saves.
 */
export async function renderScaffoldSample(
  files: Readonly<Record<string, string>>,
  variables?: ScaffoldVariables,
): Promise<string> {
  try {
    const config = parseScaffoldConfig(files['scaffold.yaml'] ?? '', 'This draft');
    const firstBoilerplate = config.boilerplate[0];
    const firstFeature = config.features[0];
    const kind: 'boilerplate' | 'feature' | undefined = firstBoilerplate
      ? 'boilerplate'
      : firstFeature
        ? 'feature'
        : undefined;
    const definition = firstBoilerplate ?? firstFeature;
    if (!definition || !kind) return 'No sample rendered: the draft declares no template.';
    const properties = (definition.variables_schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const examples = Object.fromEntries(
      Object.entries(properties).flatMap(([key, property]) => {
        const value = property?.example ?? (property?.examples as unknown[] | undefined)?.[0] ?? property?.default;
        return value === undefined ? [] : [[key, value]];
      }),
    );
    const keyedKey = `${kind}:${definition.name}`;
    const scopedVars =
      variables &&
      typeof variables[keyedKey] === 'object' &&
      variables[keyedKey] !== null &&
      !Array.isArray(variables[keyedKey])
        ? (variables[keyedKey] as ScaffoldVariables)
        : variables;
    const parsed = parseScaffoldVariables(definition.name, definition.variables_schema, scopedVars ?? examples);
    const liquid = createLiquid();
    const rendered: string[] = [];
    for (const entry of definition.includes) {
      const { source, target, conditions } = parseInclude(entry);
      if (Object.entries(conditions).some(([key, value]) => String(parsed[key]) !== value)) continue;
      const text = files[`${source}.liquid`] ?? files[source] ?? '';
      rendered.push(
        `--- ${await liquid.parseAndRender(target, parsed)} ---\n${await liquid.parseAndRender(text, parsed)}`,
      );
    }
    return [`Sample of ${definition.name}:`, ...rendered].join('\n');
  } catch (error) {
    return `No sample rendered: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Templates whose patterns match a workspace-relative path.
 * Features evaluate the deepest matching relative segment first (preserving anchored project-root patterns);
 * boilerplates evaluate workspace-relative globs directly and distinguish exact vs candidate matches.
 */
export function matchScaffoldTemplates(
  sets: readonly ScaffoldSetView[],
  target: string,
  kinds?: readonly ('feature' | 'boilerplate')[],
): ScaffoldTemplateMatch[] {
  const normalizedTarget = safeRelative(target, 'path');
  const segments = normalizedTarget.split('/');
  const allowed = new Set(kinds ?? ['feature', 'boilerplate']);
  const matches: ScaffoldTemplateMatch[] = [];
  for (const set of sets) {
    for (const template of set.templates) {
      if (!allowed.has(template.kind) || !template.patterns || template.patterns.length === 0) continue;
      const owner = template.owner ?? set.owner;
      const sourceId = template.sourceId ?? set.id;
      if (template.kind === 'feature') {
        for (let start = segments.length - 1; start >= 0; start -= 1) {
          const rest = segments.slice(start).join('/');
          if (!template.patterns.some((pattern) => minimatch(rest, pattern))) continue;
          matches.push({
            kind: 'feature',
            set: set.id,
            feature: template.name,
            name: template.name,
            description: template.description,
            variablesSchema: template.variablesSchema,
            projectPath: start === 0 ? '.' : segments.slice(0, start).join('/'),
            matchType: 'exact',
            ...(owner ? { owner } : {}),
            ...(sourceId ? { sourceId } : {}),
          });
          break;
        }
      } else {
        if (!template.patterns.some((pattern) => minimatch(normalizedTarget, pattern))) continue;
        const targetParent = segments.length > 1 ? segments.slice(0, -1).join('/') : '.';
        let matchType: 'exact' | 'candidate' = 'exact';
        let targetFolder: string | undefined;
        if (template.targetFolder && template.targetFolder !== '.') {
          const declared = safeRelative(template.targetFolder, 'targetFolder');
          if (targetParent === declared || targetParent.startsWith(`${declared}/`)) {
            matchType = 'exact';
            targetFolder = targetParent;
          } else {
            matchType = 'candidate';
            targetFolder = declared;
          }
        } else {
          matchType = 'exact';
          targetFolder = targetParent;
        }
        matches.push({
          kind: 'boilerplate',
          set: set.id,
          boilerplate: template.name,
          name: template.name,
          description: template.description,
          variablesSchema: template.variablesSchema,
          ...(targetFolder !== undefined ? { targetFolder } : {}),
          matchType,
          ...(owner ? { owner } : {}),
          ...(sourceId ? { sourceId } : {}),
        });
      }
    }
  }
  return matches;
}

const ARTIFACT_PREFIX = 'artifact:';

const inside = (root: string, candidate: string): boolean =>
  candidate === root || candidate.startsWith(`${root.replace(/\/$/u, '')}/`);

export function createScaffoldTemplates({
  path,
  workspaceRoot,
  artifactRoot,
  workflowVisible,
  fs,
  confinedWrite,
  readTemplate,
  write: customWrite,
  setName = 'This template set',
}: ScaffoldTemplatesOptions): ScaffoldTemplates {
  const liquid = createLiquid();
  let config: Promise<TemplateConfig> | undefined;

  const loadConfig = (): Promise<TemplateConfig> => {
    config ??= readTemplate('scaffold.yaml').then((text) =>
      parseScaffoldConfig(scaffoldYamlText(text, setName), setName),
    );
    return config;
  };

  const rootOf = (destination: ScaffoldTemplateDestination): string => {
    if (destination === 'space') throw new Error('Space files are created from the Space page.');
    if (destination === 'artifact') {
      if (!artifactRoot) throw new Error('This session has no artifact folder.');
      return artifactRoot;
    }
    if (!workspaceRoot) throw new Error("This session has no checkout. Use destination: 'artifact'.");
    return workspaceRoot;
  };
  const exists = async (destination: ScaffoldDestination, relative: string): Promise<boolean> =>
    getOrThrow(await fs.exists(path.join(rootOf(destination), relative), BACKGROUND_CONTEXT));
  /** What results show: artifact paths as `artifact:<path>`, workspace paths as they are. */
  const shown = (destination: ScaffoldDestination, relative: string): string =>
    destination === 'artifact' ? `${ARTIFACT_PREFIX}${relative}` : relative;

  /** The real path of a location, through its nearest existing ancestor; fails closed on non-ENOENT errors. */
  const canonical = async (location: string): Promise<string> => {
    const rest: string[] = [];
    for (let current = location; ; current = path.dirname(current)) {
      const resolved = await fs.canonicalPath(current, BACKGROUND_CONTEXT);
      if (resolved.ok) return path.join(resolved.value, ...rest.reverse());
      if (resolved.error.code !== 'not_found') {
        throw new ScaffoldCodedError({
          code: 'scaffold_path_invalid',
          detail: `Cannot resolve path "${location}": ${resolved.error.message}`,
        });
      }
      if (path.dirname(current) === current) {
        throw new ScaffoldCodedError({ code: 'scaffold_path_invalid', detail: `Cannot resolve path "${location}".` });
      }
      rest.push(path.basename(current));
    }
  };

  /** Stage-2 non-mutating confined-write preflight before admit()/canonical()/exists(). */
  const preflightWorkspace = async (plan: Plan<ScaffoldTemplateDestination>): Promise<void> => {
    if (plan.destination !== 'workspace' || customWrite || !workspaceRoot) return;
    if (!confinedWrite) {
      throw new ScaffoldCodedError({
        code: 'scaffold_destination_unavailable',
        detail: `Confined checkout writes are unavailable. ${SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY}`,
        status: 503,
      });
    }
    const targets: string[] = plan.files.map((file) => path.join(workspaceRoot, file.target));
    if (plan.projectPath !== '.') {
      targets.push(path.join(workspaceRoot, plan.projectPath));
    }
    try {
      await confinedWrite.preflight?.(workspaceRoot, targets);
    } catch (error) {
      throw mapConfinedError(error, 'scaffold_path_invalid');
    }
  };

  /** Refuses the whole plan when any target is outside what its destination admits. */
  const admit = async (plan: Plan<ScaffoldTemplateDestination>, requireConfinedWrite = true): Promise<void> => {
    if (plan.destination !== 'workspace') {
      if (customWrite) {
        throw new Error(`${setName} writes with its own writer, which supports only destination: 'workspace'.`);
      }
      for (const file of plan.files) {
        // A mention such as `@space:` or `artifact:` names another root; the destination already chose this one.
        if (/^@|:/u.test(file.target)) throw new Error(`Artifact path "${file.target}" must be a plain relative path.`);
        if (plan.destination === 'artifact') validateArtifactRead(file.target, workflowVisible);
      }
      // A Space has no root here: its own service admits the path when the caller publishes the file.
      if (plan.destination === 'artifact') rootOf(plan.destination);
      return;
    }
    // Without a checkout a plan still renders; `create` and `add` refuse when they ask for the root.
    if (!workspaceRoot) return;
    if (requireConfinedWrite) await preflightWorkspace(plan);
    const resolvedRoot = await fs.canonicalPath(workspaceRoot, BACKGROUND_CONTEXT);
    if (!resolvedRoot.ok) {
      throw new ScaffoldCodedError({
        code: 'scaffold_path_invalid',
        detail: `Workspace root "${workspaceRoot}" does not exist or is not a directory.`,
      });
    }
    const rootInfo = await fs.fileInfo(resolvedRoot.value, BACKGROUND_CONTEXT);
    if (!rootInfo.ok || rootInfo.value.kind !== 'directory') {
      throw new ScaffoldCodedError({
        code: 'scaffold_path_invalid',
        detail: `Workspace root "${workspaceRoot}" does not exist or is not a directory.`,
      });
    }
    const checkout = resolvedRoot.value;
    const artifacts = artifactRoot ? await canonical(artifactRoot) : undefined;
    for (const file of plan.files) {
      const target = await canonical(path.join(checkout, file.target));
      if (!inside(checkout, target)) {
        throw new ScaffoldCodedError({
          code: 'scaffold_path_invalid',
          detail: `${file.target} resolves outside the workspace.`,
        });
      }
      if (artifacts && inside(artifacts, target)) {
        throw new ScaffoldCodedError({
          code: 'scaffold_path_invalid',
          detail: `${file.target} is in the session artifact folder. Use destination: 'artifact'.`,
        });
      }
    }
  };

  const find = async (kind: ScaffoldTemplate['kind'], name: string): Promise<TemplateDefinition> => {
    const loaded = await loadConfig();
    const definitions = kind === 'boilerplate' ? loaded.boilerplate : loaded.features;
    const definition = definitions.find((candidate) => candidate.name === name);
    if (definition) return definition;
    const names = definitions.map((candidate) => candidate.name).join(', ');
    throw new Error(`Unknown ${kind} "${name}". Available: ${names}.`);
  };

  const parseVariables = (definition: TemplateDefinition, variables: ScaffoldVariables): ScaffoldVariables =>
    parseScaffoldVariables(definition.name, definition.variables_schema, variables);
  const assertDestination = (definition: TemplateDefinition, destination: ScaffoldTemplateDestination): void => {
    if (!(definition.destinations ?? DEFAULT_DESTINATIONS).includes(destination)) {
      throw new Error(`${definition.name} cannot be created with destination: '${destination}'.`);
    }
  };
  const resolveFiles = async (
    definition: TemplateDefinition,
    projectPath: string,
    variables: ScaffoldVariables,
    strict: boolean,
  ): Promise<PlannedFile[]> => {
    const files: PlannedFile[] = [];
    for (const entry of definition.includes) {
      const { source, target, conditions } = parseInclude(entry);
      if (Object.entries(conditions).some(([key, value]) => String(variables[key]) !== value)) continue;
      const rendered = safeRelative(
        await liquid.parseAndRender(target, variables),
        `Include target of ${source}`,
        strict,
      );
      // `{{ title | kebabCase }}.md` with a title of only punctuation would be a file named `.md`.
      if (
        !target.replace(/\/+$/u, '').split('/').at(-1)!.startsWith('.') &&
        rendered.split('/').at(-1)!.startsWith('.')
      ) {
        throw new Error(EMPTY_NAME);
      }
      files.push({
        source: safeRelative(source, 'Include source'),
        target: projectPath === '.' ? rendered : projectPath + '/' + rendered,
      });
    }
    return files;
  };

  const planCreate = async <D extends ScaffoldTemplateDestination>(
    input: Omit<ScaffoldPlanInput, 'destination'>,
    destination: D,
    requireConfinedWrite = true,
  ): Promise<Plan<D> & { ownFolder: boolean }> => {
    const definition = await find('boilerplate', input.boilerplate);
    assertDestination(definition, destination);
    const variables = parseVariables(definition, input.variables);
    const strict = destination !== 'workspace';
    const parent = safeFolder(input.targetFolder ?? definition.targetFolder ?? '.', 'targetFolder', strict);
    // A boilerplate names its project folder; Po packages without `folder` use their packageName.
    const folderTemplate =
      definition.folder ?? (typeof variables.packageName === 'string' ? '{{ packageName }}' : undefined);
    const folderName =
      folderTemplate === undefined ? undefined : await liquid.parseAndRender(folderTemplate, variables);
    if (folderName?.trim() === '') throw new Error(EMPTY_NAME);
    const folder = folderName === undefined ? undefined : safeRelative(folderName, 'folder', strict);
    const projectPath = folder === undefined ? parent : parent === '.' ? folder : parent + '/' + folder;
    const plan = {
      operation: 'create' as const,
      destination,
      projectPath,
      ownFolder: folder !== undefined,
      variables,
      files: await resolveFiles(definition, projectPath, variables, strict),
      instruction: await liquid.parseAndRender(definition.instruction, variables),
    };
    await admit(plan, requireConfinedWrite);
    return plan;
  };

  const planAdd = async (input: ScaffoldAddInput): Promise<Plan> => {
    const definition = await find('feature', input.feature);
    const destination = input.destination ?? 'workspace';
    assertDestination(definition, destination);
    const variables = parseVariables(definition, input.variables);
    const strict = destination === 'artifact';
    const projectPath = safeFolder(input.projectPath, 'projectPath', strict);
    const plan = {
      operation: 'add' as const,
      destination,
      projectPath,
      variables,
      files: await resolveFiles(definition, projectPath, variables, strict),
      instruction: await liquid.parseAndRender(definition.instruction, variables),
    };
    await admit(plan);
    return plan;
  };

  /** Shared non-mutating directory precondition for `previewFeature` and `add`. */
  const assertProjectDirectory = async (plan: Plan): Promise<void> => {
    const target = path.join(rootOf(plan.destination), plan.projectPath);
    const info = await fs.fileInfo(target, BACKGROUND_CONTEXT);
    if (!info.ok || info.value.kind !== 'directory') {
      throw new ScaffoldCodedError({
        code: 'scaffold_project_missing',
        detail: `${plan.projectPath} does not exist. Create it first with scaffold.create.`,
      });
    }
  };

  /** Shared non-mutating directory precondition for `preview` and `create`. */
  const assertCreateDirectory = async (plan: Plan & { ownFolder: boolean }): Promise<void> => {
    if (plan.ownFolder && (await exists(plan.destination, plan.projectPath))) {
      throw new ScaffoldCodedError({
        code: 'scaffold_target_exists',
        detail: `${plan.projectPath} already exists. Choose other variables or another targetFolder.`,
      });
    }
  };

  const preview = async (plan: Plan & { ownFolder?: boolean }, signal: AbortSignal): Promise<ScaffoldPreview> => {
    if (plan.operation === 'create' && plan.ownFolder !== undefined) {
      await assertCreateDirectory(plan as Plan & { ownFolder: boolean });
    } else if (plan.operation === 'add') {
      await assertProjectDirectory(plan);
    }
    const existingFiles: string[] = [];
    for (const file of plan.files) {
      signal.throwIfAborted();
      // Validate every template body on preview without writing anything.
      await renderFile(file.source, plan.variables);
      if (await exists(plan.destination, file.target)) existingFiles.push(file.target);
    }
    return {
      operation: plan.operation,
      destination: plan.destination,
      projectPath: shown(plan.destination, plan.projectPath),
      files: plan.files.map((file) => shown(plan.destination, file.target)),
      existingFiles: existingFiles.map((file) => shown(plan.destination, file)),
      instruction: plan.instruction,
    };
  };

  const renderFile = async (source: string, variables: ScaffoldVariables): Promise<string | Uint8Array> => {
    const liquidText = await readTemplate(`${source}.liquid`);
    const content = liquidText === '' || typeof liquidText !== 'string' ? await readTemplate(source) : liquidText;
    // Bytes are a binary file: copied as they are, never read as a Liquid template.
    if (typeof content !== 'string') return content;
    if (content === '') throw new Error(`${setName} has no template file ${source}.`);
    return liquid.parseAndRender(content, variables);
  };

  const write = async (plan: Plan, signal: AbortSignal): Promise<ScaffoldResult> => {
    const root = rootOf(plan.destination);
    const skippedFiles: string[] = [];
    const pending: ScaffoldFile[] = [];
    for (const file of plan.files) {
      signal.throwIfAborted();
      if (await exists(plan.destination, file.target)) skippedFiles.push(file.target);
      else pending.push({ path: file.target, content: await renderFile(file.source, plan.variables) });
    }
    const createdFiles: string[] = [];
    const result = (incomplete: boolean): ScaffoldResult => ({
      destination: plan.destination,
      projectPath: shown(plan.destination, plan.projectPath),
      createdFiles: createdFiles.map((file) => shown(plan.destination, file)),
      skippedFiles: skippedFiles.map((file) => shown(plan.destination, file)),
      incomplete,
      instruction: plan.instruction,
    });
    if (pending.length === 0) return result(false);
    try {
      if (customWrite) {
        signal.throwIfAborted();
        const written = await customWrite(
          { operation: plan.operation, workspaceRoot: root, projectPath: plan.projectPath, files: pending },
          signal,
        );
        createdFiles.push(...new Set(written.filter((file) => !skippedFiles.includes(file))));
      } else if (plan.destination === 'artifact') {
        for (const file of pending) {
          signal.throwIfAborted();
          // Exclusive: a file that appeared since the check above fails this call instead of being replaced.
          await createArtifactText(path, root, file.path, file.content, fs);
          createdFiles.push(file.path);
        }
      } else {
        if (!confinedWrite) {
          throw new ScaffoldCodedError({
            code: 'scaffold_destination_unavailable',
            detail: `Confined checkout writes are unavailable. ${SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY}`,
            status: 503,
          });
        }
        const canonicalRoot = await canonical(root);
        for (const file of pending) {
          signal.throwIfAborted();
          try {
            await confinedWrite.write(canonicalRoot, file.path, file.content);
          } catch (writeError) {
            throw mapConfinedError(writeError, 'scaffold_failed');
          }
          createdFiles.push(file.path);
        }
      }
    } catch (error) {
      if (customWrite) {
        // The writer did not return its output paths. Only recover planned targets
        // that were absent before writing, not skipped files or unknown outputs.
        for (const target of new Set(pending.map((file) => file.path))) {
          if (await exists(plan.destination, target)) createdFiles.push(target);
        }
      }
      if (createdFiles.length > 0) return result(true);
      if (error instanceof ScaffoldCodedError) {
        throw new ScaffoldCodedError({
          code: error.code,
          detail: `Scaffold stopped before writing any files: ${error.message}`,
          cause: error,
          ...(error.status !== undefined ? { status: error.status } : {}),
        });
      }
      const mapped = mapConfinedError(error, 'scaffold_failed');
      if (mapped.code !== 'scaffold_failed') {
        throw new ScaffoldCodedError({
          code: mapped.code,
          detail: `Scaffold stopped before writing any files: ${mapped.message}`,
          cause: error,
          ...(mapped.status !== undefined ? { status: mapped.status } : {}),
        });
      }
      const reason = error instanceof Error ? `: ${error.message}` : '.';
      throw new Error(`Scaffold stopped before writing any files${reason}`, { cause: error });
    }
    return result(false);
  };

  return {
    async list() {
      return listScaffoldTemplates(await loadConfig());
    },
    async preview(input, signal) {
      return preview(await planCreate(input, input.destination ?? 'workspace'), signal);
    },
    async previewFeature(input, signal) {
      return preview(await planAdd(input), signal);
    },
    async plan(input, signal) {
      if (customWrite) throw new Error(`${setName} writes with its own writer, so it cannot be planned.`);
      const plan = await planCreate(input, input.destination ?? 'workspace', false);
      const files: ScaffoldFile[] = [];
      for (const file of plan.files) {
        signal.throwIfAborted();
        files.push({ path: file.target, content: await renderFile(file.source, plan.variables) });
      }
      return { destination: plan.destination, files, instruction: plan.instruction };
    },
    async create(input, signal) {
      const plan = await planCreate(input, input.destination ?? 'workspace');
      await assertCreateDirectory(plan);
      if (!plan.ownFolder) {
        const { existingFiles } = await preview(plan, signal);
        if (existingFiles.length > 0)
          throw new ScaffoldCodedError({
            code: 'scaffold_target_exists',
            detail: `${existingFiles.join(', ')} already exist. Nothing was written.`,
          });
      }
      return write(plan, signal);
    },
    async add(input, signal) {
      const plan = await planAdd(input);
      await assertProjectDirectory(plan);
      return write(plan, signal);
    },
  };
}
