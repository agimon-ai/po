import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Schema } from 'effect';

import {
  PO_SCAFFOLD_SERVICE,
  SCAFFOLD_BUILTIN_SET_ID,
  SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY,
  SCAFFOLD_ERROR_CODES,
} from '../../constants/scaffold';
import { ScaffoldCodedError } from '../../dataTypes/ScaffoldCodedError';
import { ScaffoldSetChangedError } from '../../dataTypes/ScaffoldSetChangedError';
import {
  scaffoldAddSchema,
  scaffoldCreateSchema,
  scaffoldListSchema,
  scaffoldSetRefSchema,
  scaffoldSetRemoveSchema,
  scaffoldSetSaveSchema,
  scaffoldTemplateDraftRefSchema,
} from '../../schemas/scaffoldInputs';
import type { ScaffoldHostKind } from '../../types/apiRoutes';
import type {
  ScaffoldDestination,
  ScaffoldErrorCode,
  ScaffoldSetBaseline,
  ScaffoldSetScope,
  ScaffoldSetView,
} from '../../types/scaffold';
import type { ScaffoldLibrary } from '../scaffoldLibrary/type';
import {
  createScaffoldTemplates,
  isSpaceEligibleTemplate,
  listScaffoldTemplates,
  mapConfinedError,
  matchScaffoldTemplates,
  parseScaffoldConfig,
  renderScaffoldSample,
} from '../scaffoldTemplates';
import type { ScaffoldTemplates } from '../scaffoldTemplates/type';
import type { ScaffoldAuthorNamespaceOptions, ScaffoldNamespaceOptions } from './type';

const DECLARATIONS = `
/** destinations lists where it may be created; absent means 'workspace' and 'artifact'. 'space' is the Space page's own picker. */
interface ScaffoldTemplate { name: string; kind: 'boilerplate' | 'feature'; description: string; targetFolder?: string; variablesSchema: Record<string, unknown>; destinations?: ('workspace' | 'artifact' | 'space')[]; fileCount: number; origin?: 'builtin' | 'plugin' | 'host' | 'personal' | 'workspace'; owner?: string; sourceId?: string; replaces?: { origin: string; sourceId: string; owner?: string } }
/** builtin ships with Po, plugin comes from a package; host, personal and workspace are sets people keep. */
interface ScaffoldSet { id: string; label: string; description: string; origin: 'builtin' | 'plugin' | 'host' | 'personal' | 'workspace'; owner?: string; conflicts?: { kind: 'boilerplate' | 'feature'; name: string; reason: string; competing: { sourceId: string; origin: string; owner?: string }[] }[]; templates: ScaffoldTemplate[] }
/** set defaults to 'po-extension', the Po plugin package templates. destination 'artifact' writes into this session's artifact folder, outside the checkout; paths then read 'artifact:<path>'. */
interface ScaffoldCreateInput { set?: string; boilerplate: string; variables: Record<string, unknown>; targetFolder?: string; destination?: 'workspace' | 'artifact' }
interface ScaffoldAddInput { set?: string; feature: string; projectPath: string; variables: Record<string, unknown>; destination?: 'workspace' | 'artifact' }
/** A template that matches the asked path; features carry projectPath for add, boilerplates carry targetFolder for create. */
type ScaffoldTemplateMatch =
  | { kind: 'feature'; set: string; feature: string; name: string; description: string; variablesSchema: Record<string, unknown>; projectPath: string; matchType: 'exact' | 'candidate'; owner?: string; sourceId?: string }
  | { kind: 'boilerplate'; set: string; boilerplate: string; name: string; description: string; variablesSchema: Record<string, unknown>; targetFolder?: string; matchType: 'exact' | 'candidate'; owner?: string; sourceId?: string };
interface ScaffoldPreview { operation: 'create' | 'add'; destination: 'workspace' | 'artifact'; projectPath: string; files: string[]; existingFiles: string[]; instruction: string }
/** Check incomplete before continuing: a write can stop after creating only some files. */
interface ScaffoldResult { destination: 'workspace' | 'artifact'; projectPath: string; createdFiles: string[]; skippedFiles: string[]; incomplete: boolean; instruction: string }
/** An allowlisted agent status projection for a template set; never exposes host paths or raw parser errors. */
interface ScaffoldSetStatus { id: string; origin: 'builtin' | 'plugin' | 'host' | 'personal' | 'workspace'; status: 'enabled' | 'off' | 'broken' | 'conflicted' | 'inert' | 'not_registered_here'; reasonCode: string; recoveryAction: string }
declare const scaffold: {
  /** Template sets agents may use, each with its boilerplates, features and variable JSON Schemas. */
  list(): Promise<ScaffoldSet[]>;
  /** Every enabled template that creates this workspace-relative file, such as 'packages/x/src/services/foo/index.ts'. */
  list(input: { path: string; kinds?: ('feature' | 'boilerplate')[] }): Promise<ScaffoldTemplateMatch[]>;
  /** Allowlisted agent status projection for all sets or one named set. */
  list(input: { status: true; set?: string }): Promise<ScaffoldSetStatus[]>;
  /** Resolve a new project's folder and files without writing. */
  preview(input: ScaffoldCreateInput): Promise<ScaffoldPreview>;
  /** Resolve a feature's files in an existing folder without writing. */
  previewFeature(input: ScaffoldAddInput): Promise<ScaffoldPreview>;
  /** Write a new project; refuses when its folder, or any file it writes, exists. */
  create(input: ScaffoldCreateInput): Promise<ScaffoldResult>;
  /** Write a feature's missing files into an existing folder; existing files are skipped. */
  add(input: ScaffoldAddInput): Promise<ScaffoldResult>;
};`;

const AUTHOR_DECLARATIONS = `
/** host: this computer, or your org on a hosted service. personal: only your own sessions, where offered. workspace: this repository. */
type ScaffoldScope = 'host' | 'personal' | 'workspace';
interface ScaffoldSetEntry {
  id: string; label: string; description: string;
  origin: 'builtin' | 'plugin' | ScaffoldScope;
  /** False when it is turned off for agents in Settings. */
  enabled: boolean;
  /** The origin this set replaces by id; workspace beats personal beats host beats plugin. */
  overrides?: string;
  path?: string; files?: string[]; error?: string;
  templates: { name: string; kind: 'boilerplate' | 'feature'; description: string }[];
}
/** files maps set-relative paths to text and must include scaffold.yaml. sampleVariables render one sample on the approval card and are never saved. */
interface ScaffoldSetDraft { scope: ScaffoldScope; id: string; label: string; description: string; files: Record<string, string>; sampleVariables?: Record<string, unknown> }
declare const scaffoldAuthor: {
  /** Every set, including ones turned off. */
  list(): Promise<ScaffoldSetEntry[]>;
  /** The scopes sets can be saved to here; personal appears only where you have a level of your own. */
  scopes(): Promise<ScaffoldScope[]>;
  /** The files of a saved set, to edit and save back. */
  read(ref: { scope: ScaffoldScope; id: string }): Promise<Record<string, string>>;
  /** Extract one template from a composed set into a single-template extending overlay draft. */
  read(ref: { set: string; template: string; kind?: 'boilerplate' | 'feature' }): Promise<{ set: string; kind: 'boilerplate' | 'feature'; template: string; replaces: { origin: string; sourceId: string; owner?: string }; draft: ScaffoldSetDraft }>;
  /** Create or replace a set. The person approves each call. */
  save(draft: ScaffoldSetDraft): Promise<ScaffoldSetEntry>;
  /** Delete a saved set. The person approves each call. */
  remove(ref: { scope: ScaffoldScope; id: string }): Promise<void>;
};`;

const SCAFFOLD_ERROR_CODE_SET = new Set<string>(SCAFFOLD_ERROR_CODES);

/** Centrally classifies any scaffold or scaffoldAuthor failure into the closed 21-code vocabulary with `[<code>]` prefix. */
export function classifyScaffoldError(error: unknown): ScaffoldCodedError {
  if (error instanceof ScaffoldCodedError) return error;
  const rawCode =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (rawCode && SCAFFOLD_ERROR_CODE_SET.has(rawCode)) {
    return new ScaffoldCodedError({ code: rawCode as ScaffoldErrorCode, detail: message, cause: error });
  }
  const bracketMatch = /^\[([a-z_]+)\]/u.exec(message);
  if (bracketMatch && SCAFFOLD_ERROR_CODE_SET.has(bracketMatch[1]!)) {
    return new ScaffoldCodedError({ code: bracketMatch[1]! as ScaffoldErrorCode, detail: message, cause: error });
  }
  const prefixMatch = /^([a-z_]+):/u.exec(message);
  if (prefixMatch && SCAFFOLD_ERROR_CODE_SET.has(prefixMatch[1]!)) {
    return new ScaffoldCodedError({ code: prefixMatch[1]! as ScaffoldErrorCode, detail: message, cause: error });
  }
  if (error instanceof ScaffoldSetChangedError || /changed (while|since)/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_changed_since_approval', detail: message, cause: error });
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new ScaffoldCodedError({
      code: 'scaffold_cancelled',
      detail: message || 'Scaffold operation cancelled.',
      cause: error,
    });
  }
  if (Schema.isSchemaError(error)) {
    return new ScaffoldCodedError({ code: 'scaffold_input_invalid', detail: message, cause: error });
  }
  const confined = mapConfinedError(error, 'scaffold_failed');
  if (confined.code !== 'scaffold_failed') return confined;
  if (/scaffold_locked|\bbusy\b/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_locked', detail: message, cause: error });
  }
  if (/65,536|inventory exceeds/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_card_too_large', detail: message, cause: error });
  }
  if (/turned off in Settings/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_set_off', detail: message, cause: error });
  }
  if (/Unknown template set|There is no (host|personal|workspace) template set/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_set_unknown', detail: message, cause: error });
  }
  if (/Unknown (boilerplate|feature)/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_template_unknown', detail: message, cause: error });
  }
  if (/Invalid variables/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_variables_invalid', detail: message, cause: error });
  }
  if (/already exists|already exist/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_target_exists', detail: message, cause: error });
  }
  if (/does not exist/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_project_missing', detail: message, cause: error });
  }
  if (/inside the workspace|forward slashes|plain relative path|non-regular|private/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_path_invalid', detail: message, cause: error });
  }
  if (
    /no checkout|no artifact folder|unavailable on this host|cannot be created with destination|own writer/iu.test(
      message,
    )
  ) {
    return new ScaffoldCodedError({ code: 'scaffold_destination_unavailable', detail: message, cause: error });
  }
  if (/(Personal|Host|Workspace) template sets/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_scope_unavailable', detail: message, cause: error });
  }
  if (
    /invalid scaffold\.yaml|no scaffold\.yaml|not text|not readable|declares no boilerplate|includes files the set does not have/iu.test(
      message,
    )
  ) {
    return new ScaffoldCodedError({ code: 'scaffold_set_unreadable', detail: message, cause: error });
  }
  if (/Liquid|no template file|undefined variable|must contain at least one letter/iu.test(message)) {
    return new ScaffoldCodedError({ code: 'scaffold_render_failed', detail: message, cause: error });
  }
  return new ScaffoldCodedError({ code: 'scaffold_failed', detail: message, cause: error });
}

interface AgentSetStatus {
  readonly id: string;
  readonly origin: ScaffoldSetView['origin'];
  readonly status: 'enabled' | 'off' | 'broken' | 'conflicted' | 'inert' | 'not_registered_here';
  readonly reasonCode: string;
  readonly recoveryAction: string;
}

/** Allowlisted agent status projection: zero host paths, layer.path, layer.error, or raw parser text. */
function projectAgentStatus(sets: readonly ScaffoldSetView[], filterSet?: string): AgentSetStatus[] {
  const matching = filterSet === undefined ? sets : sets.filter((set) => set.id === filterSet);
  if (filterSet !== undefined && matching.length === 0) {
    return [
      {
        id: filterSet,
        origin: 'builtin',
        status: 'not_registered_here',
        reasonCode: 'scaffold_set_unknown',
        recoveryAction: 'Check installed plugins or list available sets with scaffold.list().',
      },
    ];
  }
  return matching.map((set): AgentSetStatus => {
    const brokenLayer = set.layers?.find((layer) => layer.errorCode !== undefined || layer.error !== undefined);
    const hasConflict =
      (set.conflicts !== undefined && set.conflicts.length > 0) ||
      set.layers?.some((layer) => layer.conflicts !== undefined && layer.conflicts.length > 0) === true;
    const isInert =
      set.layers !== undefined &&
      set.layers.length > 0 &&
      set.layers.every((layer) => layer.mode === 'extend' && !layer.enabled);
    if (set.error !== undefined || brokenLayer !== undefined) {
      return {
        id: set.id,
        origin: set.origin,
        status: 'broken',
        reasonCode: brokenLayer?.errorCode ?? 'scaffold_set_unreadable',
        recoveryAction:
          brokenLayer?.recoveryAction ?? 'Inspect and repair the template set in Help mode with scaffoldAuthor.list().',
      };
    }
    if (isInert) {
      return {
        id: set.id,
        origin: set.origin,
        status: 'inert',
        reasonCode: 'scaffold_set_off',
        recoveryAction: 'Enable or install the base template set this contribution extends.',
      };
    }
    if (!set.enabled) {
      return {
        id: set.id,
        origin: set.origin,
        status: 'off',
        reasonCode: 'scaffold_set_off',
        recoveryAction: 'Turn the template set on in Settings > Templates.',
      };
    }
    if (hasConflict) {
      return {
        id: set.id,
        origin: set.origin,
        status: 'conflicted',
        reasonCode: 'scaffold_template_conflict',
        recoveryAction: 'Resolve the conflicting template contribution in Settings > Templates or Help mode.',
      };
    }
    return {
      id: set.id,
      origin: set.origin,
      status: 'enabled',
      reasonCode: 'ok',
      recoveryAction: 'Ready to use with scaffold.preview() or scaffold.create().',
    };
  });
}

/** Per-run guard shared by both namespaces: same session, live run, live owner. */
function guard(run: PoCodemodeRun, owner: { sessionId: string; signal: AbortSignal; assertAvailable: () => void }) {
  if (run.sessionId !== owner.sessionId) throw new Error('Scaffold belongs to a different session.');
  let disposed = false;
  run.onDispose(() => {
    disposed = true;
  });
  const signal = AbortSignal.any([owner.signal, run.signal]);
  const assertActive = () => {
    signal.throwIfAborted();
    if (disposed) throw new Error('Scaffold run is disposed.');
    owner.assertAvailable();
  };
  assertActive();
  const call = async (work: () => Promise<unknown>) => {
    try {
      assertActive();
      const result = await work();
      assertActive();
      return JSON.parse(JSON.stringify(result ?? null)) as unknown;
    } catch (error) {
      throw classifyScaffoldError(error);
    }
  };
  return { signal, call };
}

export function createScaffoldNamespace(options: ScaffoldNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'scaffold',
    access: {
      caller: 'main',
      effect: 'write',
      members: {
        list: { effect: 'read' },
        preview: { effect: 'read' },
        previewFeature: { effect: 'read' },
      },
    },
    summary:
      'Create projects, documents and Po plugin packages from template sets, and add features to them. list() shows each set and variable schema; preview before create or add. Never overwrites files.',
    portable: true,
    errorCodes: SCAFFOLD_ERROR_CODES,
    usesServices: [PO_SCAFFOLD_SERVICE],
    declarations: DECLARATIONS,
    bind(run) {
      const { signal, call } = guard(run, options);
      const preflightCheckout = async (destination: ScaffoldDestination): Promise<void> => {
        if (destination === 'artifact' || !options.workspaceRoot) return;
        if (!options.confinedWrite) {
          throw new ScaffoldCodedError({
            code: 'scaffold_destination_unavailable',
            detail: `Confined checkout writes are unavailable. ${SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY}`,
            status: 503,
          });
        }
        try {
          await options.confinedWrite.preflight?.(options.workspaceRoot);
        } catch (error) {
          throw mapConfinedError(error, 'scaffold_path_invalid');
        }
      };
      const templatesFor = async (
        set: string | undefined,
        kind: 'boilerplate' | 'feature',
        name: string,
      ): Promise<ScaffoldTemplates> => {
        const { source } = await options.library.openTemplate(
          { set: set ?? SCAFFOLD_BUILTIN_SET_ID, kind, name },
          signal,
        );
        return createScaffoldTemplates({
          path: options.path,
          ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
          ...(options.artifactRoot ? { artifactRoot: options.artifactRoot } : {}),
          ...(options.workflowVisible ? { workflowVisible: options.workflowVisible } : {}),
          fs: options.fs,
          ...(options.confinedWrite ? { confinedWrite: options.confinedWrite } : {}),
          readTemplate: source.readTemplate,
          ...(source.write ? { write: source.write } : {}),
          setName: `Template set "${source.id}"`,
        });
      };
      const members: Record<string, unknown> = Object.create(null);
      members.list = (input?: unknown) =>
        call(async () => {
          const { path, kinds, status, set } = Schema.decodeUnknownSync(scaffoldListSchema, {
            onExcessProperty: 'error',
          })(input ?? {});
          const allSets = await options.library.list(signal);
          if (status === true) return projectAgentStatus(allSets, set);
          const sets = allSets.filter((entry) => entry.enabled && !entry.error);
          if (path !== undefined) return matchScaffoldTemplates(sets, path, kinds);
          return sets.map(({ id, label, description, origin, owner, conflicts, templates }) => ({
            id,
            label,
            description,
            origin,
            ...(owner ? { owner } : {}),
            ...(conflicts && conflicts.length > 0 ? { conflicts } : {}),
            templates: templates.map(({ patterns: _patterns, ...template }) => template),
          }));
        });
      members.preview = (input: unknown) =>
        call(async () => {
          const parsed = Schema.decodeUnknownSync(scaffoldCreateSchema, { onExcessProperty: 'error' })(input);
          await preflightCheckout(parsed.destination);
          return (await templatesFor(parsed.set, 'boilerplate', parsed.boilerplate)).preview(parsed, signal);
        });
      members.previewFeature = (input: unknown) =>
        call(async () => {
          const parsed = Schema.decodeUnknownSync(scaffoldAddSchema, { onExcessProperty: 'error' })(input);
          await preflightCheckout(parsed.destination);
          return (await templatesFor(parsed.set, 'feature', parsed.feature)).previewFeature(parsed, signal);
        });
      members.create = (input: unknown) =>
        call(async () => {
          const parsed = Schema.decodeUnknownSync(scaffoldCreateSchema, { onExcessProperty: 'error' })(input);
          await preflightCheckout(parsed.destination);
          return (await templatesFor(parsed.set, 'boilerplate', parsed.boilerplate)).create(parsed, signal);
        });
      members.add = (input: unknown) =>
        call(async () => {
          const parsed = Schema.decodeUnknownSync(scaffoldAddSchema, { onExcessProperty: 'error' })(input);
          await preflightCheckout(parsed.destination);
          return (await templatesFor(parsed.set, 'feature', parsed.feature)).add(parsed, signal);
        });
      return members;
    },
  };
}

/** Approval cards hold bounded text: title 120, summary 600, detail value 300. */
// safety-cap: approval card UI text bound
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const CONTENT_LIMIT = 65_536;

/** The full content, dropping the sample first; paths and raw files are never cut, so too much refuses. */
function exactContent(content: string, sample = ''): string {
  if (content.length > CONTENT_LIMIT)
    throw new ScaffoldCodedError({
      code: 'scaffold_card_too_large',
      detail:
        'Template approval content exceeds 65,536 UTF-16 code units. Split the set into smaller sets and save each.',
    });
  const withSample = `${content}\n\n${sample}`;
  return sample !== '' && withSample.length <= CONTENT_LIMIT ? withSample : content;
}

/** The card is built from a fresh snapshot; it must equal the one `resolve` bound, or the person would see another. */
function assertBound(bound: ScaffoldSetBaseline | undefined, now: ScaffoldSetBaseline) {
  if (!bound || bound.target !== now.target || bound.digest !== now.digest || bound.impact !== now.impact)
    throw new ScaffoldCodedError({
      code: 'scaffold_changed_since_approval',
      detail: 'The template set changed while its approval was prepared. Nothing was changed; ask again.',
    });
}

/** What a scope means to the person approving, in a few words. */
const SCOPE_LABELS: Record<ScaffoldHostKind, Record<ScaffoldSetScope, string>> = {
  computer: { host: 'computer', personal: 'personal', workspace: 'repository' },
  org: { host: 'org', personal: 'personal', workspace: 'repository' },
};
/**
 * Saving or removing a set changes what later sessions can write, so the person approves each call. `resolve`
 * binds the snapshot the card shows into the replayed call; commit refuses when the set no longer matches it.
 */
export function scaffoldAuthorApproval(
  host: ScaffoldHostKind,
  library: ScaffoldLibrary,
  signal: AbortSignal,
  scope?: Pick<PoServerScopeService, 'resolve'>,
): Readonly<Record<'save' | 'remove', PoApprovalPolicy>> {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    scope?.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars);
  const scopeLabel = (scope: ScaffoldSetScope) => {
    switch (SCOPE_LABELS[host][scope]) {
      case 'computer':
        return t('scaffold.approval.computer', 'computer');
      case 'org':
        return t('scaffold.approval.org', 'org');
      case 'personal':
        return t('scaffold.approval.personal', 'personal');
      default:
        return t('scaffold.approval.repository', 'repository');
    }
  };
  const reach = (scope: ScaffoldSetScope) => {
    if (scope === 'personal') return t('scaffold.approval.personalReach', 'Agents in the sessions you start');
    if (scope === 'workspace')
      return t('scaffold.approval.workspaceReach', 'Agents in every session of this repository');
    return host === 'org'
      ? t('scaffold.approval.orgReach', 'Agents in every session in your org')
      : t('scaffold.approval.computerReach', 'Agents in every workspace on this computer');
  };
  const name = (scope: ScaffoldSetScope, id: string) =>
    t('scaffold.approval.setName', 'the {scope} template set "{id}"', { scope: scopeLabel(scope), id });
  const none = () => t('scaffold.approval.none', 'None');
  const pathList = (label: string, paths: readonly string[]) =>
    `${label} (${paths.length}):${paths.map((file) => `\n  ${file}`).join('')}`;
  const conflictKeyFor = (input: unknown, resolvedArgs?: readonly unknown[]): string | undefined => {
    const candidate = (resolvedArgs?.[0] ?? input) as { scope?: unknown; id?: unknown } | undefined;
    if (typeof candidate?.scope === 'string' && typeof candidate?.id === 'string') {
      return `scaffold:${candidate.scope}:${candidate.id}`;
    }
    return undefined;
  };
  return {
    save: {
      requirement: 'human',
      conflictKey: conflictKeyFor,
      conflictCode: 'scaffold_pending_exists',
      resolve: async ([input]) => {
        try {
          const { baseline: _agentValue, ...draft } = Schema.decodeUnknownSync(scaffoldSetSaveSchema, {
            onExcessProperty: 'error',
          })(input);
          const prepared = await library.prepareSave(draft, signal);
          return [{ ...prepared.draft, baseline: prepared.baseline }];
        } catch (error) {
          throw classifyScaffoldError(error);
        }
      },
      describe: async (input) => {
        try {
          const { baseline, ...rest } = Schema.decodeUnknownSync(scaffoldSetSaveSchema, { onExcessProperty: 'error' })(
            input,
          );
          const { draft, replaces, added, changed, removed, impact, ...prepared } = await library.prepareSave(
            rest,
            signal,
          );
          assertBound(baseline, prepared.baseline);
          const parsedConfig = parseScaffoldConfig(draft.files['scaffold.yaml'] ?? '', `Set ${draft.id}`);
          const templates = listScaffoldTemplates(parsedConfig);
          const addedNames = templates.filter((tpl) => !tpl.replaces).map((tpl) => `${tpl.kind}:${tpl.name}`);
          const replacedNames = templates
            .filter((tpl) => tpl.replaces !== undefined)
            .map((tpl) => `${tpl.kind}:${tpl.name} <- ${tpl.replaces!.origin}/${tpl.replaces!.sourceId}`);
          const spaceEligible = templates.some((tpl) => isSpaceEligibleTemplate(tpl));
          const sample = await renderScaffoldSample(draft.files, draft.sampleVariables);
          const verification = sample.startsWith('Sample of ')
            ? 'Syntax-checked and sample-rendered'
            : 'Syntax-checked';
          const active = impact.hiddenBy
            ? t('scaffold.approval.hiddenBy', 'Hidden by {origin}', { origin: impact.hiddenBy })
            : impact.enabled
              ? t('scaffold.approval.yes', 'Yes')
              : t('scaffold.approval.turnedOff', 'Turned off in Settings');
          const content = exactContent(
            [
              pathList(t('scaffold.approval.added', 'Added'), added),
              pathList(t('scaffold.approval.changed', 'Changed'), changed),
              pathList(t('scaffold.approval.removed', 'Removed'), removed),
              '',
              ...Object.entries(draft.files).map(
                ([file, text]) =>
                  // A NUL marks bytes saved as text; the card names them instead of printing them.
                  `=== ${file} ===\n${text.includes('\0') ? `(binary, ${new TextEncoder().encode(text).length} bytes)` : text}`,
              ),
            ].join('\n'),
            sample,
          );
          const details: { label: string; value: string }[] = [
            { label: t('scaffold.approval.scope', 'Scope'), value: clip(scopeLabel(draft.scope), 300) },
            { label: t('scaffold.approval.set', 'Set'), value: clip(draft.id, 300) },
            ...(parsedConfig.extends
              ? [{ label: t('scaffold.approval.extends', 'Extends'), value: clip(parsedConfig.extends, 300) }]
              : []),
            ...(addedNames.length > 0
              ? [
                  {
                    label: t('scaffold.approval.adds', 'Adds'),
                    value: clip(`${addedNames.length}: ${addedNames.join(', ')}`, 300),
                  },
                ]
              : []),
            ...(replacedNames.length > 0
              ? [{ label: t('scaffold.approval.replaces', 'Replaces'), value: clip(replacedNames.join(', '), 300) }]
              : []),
            {
              label: t('scaffold.approval.changes', 'Changes'),
              value: clip(`+${added.length} ~${changed.length} -${removed.length} files`, 300),
            },
            {
              label: t('scaffold.approval.replacesSavedSet', 'Replaces saved set'),
              value: replaces ? t('scaffold.approval.yes', 'Yes') : t('scaffold.approval.no', 'No'),
            },
            { label: t('scaffold.approval.overrides', 'Overrides'), value: clip(impact.overrides ?? none(), 300) },
            { label: t('scaffold.approval.activeAfterSave', 'Active after save'), value: clip(active, 300) },
            ...(spaceEligible
              ? [
                  {
                    label: t('scaffold.approval.spaceReach', 'Space reach'),
                    value: clip('Appears in Space template picker', 300),
                  },
                ]
              : []),
            { label: t('scaffold.approval.verification', 'Verification'), value: clip(verification, 300) },
          ];
          return {
            source: t('scaffold.approval.templates', 'Templates'),
            title: clip(t('scaffold.approval.saveTitle', 'Save {name}', { name: name(draft.scope, draft.id) }), 120),
            summary: t('scaffold.approval.saveSummary', 'Save this template set. {reach} can use it.', {
              reach: reach(draft.scope),
            }),
            details: details.slice(0, 12),
            content,
          };
        } catch (error) {
          throw classifyScaffoldError(error);
        }
      },
    },
    remove: {
      requirement: 'human',
      conflictKey: conflictKeyFor,
      conflictCode: 'scaffold_pending_exists',
      resolve: async ([input]) => {
        try {
          // An agent cannot pick the snapshot: whatever it passed is replaced by the one taken now.
          const { baseline: _agentValue, ...ref } = Schema.decodeUnknownSync(scaffoldSetRemoveSchema, {
            onExcessProperty: 'error',
          })(input);
          return [{ ...ref, baseline: (await library.prepareRemove(ref, signal)).baseline }];
        } catch (error) {
          throw classifyScaffoldError(error);
        }
      },
      describe: async (input) => {
        try {
          const { baseline, ...ref } = Schema.decodeUnknownSync(scaffoldSetRemoveSchema, { onExcessProperty: 'error' })(
            input,
          );
          const prepared = await library.prepareRemove(ref, signal);
          assertBound(baseline, prepared.baseline);
          return {
            source: t('scaffold.approval.templates', 'Templates'),
            title: t('scaffold.approval.removeatemplateset', 'Remove a template set'),
            summary: t('scaffold.approval.removeSummary', 'Delete {name} and its files.', {
              name: name(ref.scope, ref.id),
            }),
            details: [
              { label: t('scaffold.approval.scope', 'Scope'), value: clip(scopeLabel(ref.scope), 300) },
              { label: t('scaffold.approval.set', 'Set'), value: clip(ref.id, 300) },
              { label: t('scaffold.approval.filesRemoved', 'Files removed'), value: String(prepared.files.length) },
              {
                label: t('scaffold.approval.activeAfterRemove', 'Active after remove'),
                value: clip(prepared.activeAfter ?? none(), 300),
              },
            ],
            content: exactContent(pathList(t('scaffold.approval.removed', 'Removed'), prepared.files)),
          };
        } catch (error) {
          throw classifyScaffoldError(error);
        }
      },
    },
  };
}

export function createScaffoldAuthorNamespace(options: ScaffoldAuthorNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'scaffoldAuthor',
    summary:
      'Help mode only: save, read or remove the host, personal and workspace template sets the scaffold namespace offers. The person approves every save and remove.',
    portable: true,
    errorCodes: SCAFFOLD_ERROR_CODES,
    usesServices: [PO_SCAFFOLD_SERVICE],
    declarations: AUTHOR_DECLARATIONS,
    approval: scaffoldAuthorApproval(options.host ?? 'computer', options.library, options.signal, options.scope),
    bind(run) {
      const { signal, call } = guard(run, options);
      const members: Record<string, unknown> = Object.create(null);
      members.list = () =>
        call(async () =>
          (await options.library.list(signal)).map((set) => ({
            ...set,
            templates: set.templates.map(({ name, kind, description }) => ({ name, kind, description })),
          })),
        );
      members.scopes = () => call(() => options.library.scopes(signal));
      members.read = (input: unknown) =>
        call(async () => {
          if (typeof input === 'object' && input !== null && 'template' in input) {
            return options.library.readTemplateDraft(
              Schema.decodeUnknownSync(scaffoldTemplateDraftRefSchema, { onExcessProperty: 'error' })(input),
              signal,
            );
          }
          return options.library.readFiles(
            Schema.decodeUnknownSync(scaffoldSetRefSchema, { onExcessProperty: 'error' })(input),
            signal,
          );
        });
      members.save = (input: unknown) =>
        call(async () => {
          const parsed = Schema.decodeUnknownSync(scaffoldSetSaveSchema, { onExcessProperty: 'error' })(input);
          if (!parsed.baseline) {
            throw new ScaffoldCodedError({
              code: 'scaffold_changed_since_approval',
              detail: 'Saving a template set requires a server-bound approval baseline.',
            });
          }
          return options.library.save(parsed, signal);
        });
      members.remove = (input: unknown) =>
        call(async () => {
          const parsed = Schema.decodeUnknownSync(scaffoldSetRemoveSchema, { onExcessProperty: 'error' })(input);
          if (!parsed.baseline) {
            throw new ScaffoldCodedError({
              code: 'scaffold_changed_since_approval',
              detail: 'Removing a template set requires a server-bound approval baseline.',
            });
          }
          return options.library.remove(parsed, signal);
        });
      return members;
    },
  };
}
