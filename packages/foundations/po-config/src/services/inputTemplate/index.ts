import type {
  ModelPromptComposition,
  ModelPromptContext,
  ModelPromptDefinition,
  ModelPromptOverride,
  ModelPromptValidation,
} from '@agimon-ai/po-core/modelPrompts';
import { Context, Effect, References } from 'effect';
import { Liquid, type Template } from 'liquidjs';

import { InputTemplateFailure } from '../../dataTypes/configErrors';
import type { InputTemplateOptions, InputTemplatePart, InputTemplateRunEffect } from './type';

const MAX_BYTES = 65_536;
const MAX_REFERENCES = 16;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
let engine: Liquid | undefined;
/** Built on first render: constructing the engine registers every tag and filter, which a Worker pays at startup. */
const liquid = (): Liquid =>
  (engine ??= new Liquid({ strictVariables: true, strictFilters: true, ownPropertyOnly: true }));

function invalid(): Error {
  return new Error('Unsupported input template');
}

function validName(name: string): boolean {
  return NAME.test(name) && !FORBIDDEN.has(name);
}

/** Includes unsupported template openings so they fail closed rather than being typed literally. */
export function hasInputTemplate(value: string): boolean {
  return /\$\{|\{\{|\{%/u.test(value);
}

/** Interpolation only. No tags, filters, dynamic keys, expressions or recursive evaluation. */
export function parseInputTemplate(value: string): InputTemplatePart[] {
  if (typeof value !== 'string' || new TextEncoder().encode(value).length > MAX_BYTES) throw invalid();
  const parts: InputTemplatePart[] = [];
  const openings = /\$\{|\{\{|\{%/gu;
  let cursor = 0;
  let references = 0;
  for (let match = openings.exec(value); match; match = openings.exec(value)) {
    const open = match.index;
    if (open > cursor) parts.push({ kind: 'text', text: value.slice(cursor, open) });
    if (match[0] === '{%') throw invalid();
    const closing = match[0] === '${' ? '}' : '}}';
    const close = value.indexOf(closing, open + 2);
    if (close === -1) throw invalid();
    const reference = /^(env|secret|secrets)\.([A-Za-z_][A-Za-z0-9_]*)$/u.exec(value.slice(open + 2, close).trim());
    if (!reference || !validName(reference[2]!) || ++references > MAX_REFERENCES) throw invalid();
    parts.push({ kind: reference[1] === 'env' ? 'env' : 'secret', name: reference[2]! });
    cursor = close + closing.length;
    openings.lastIndex = cursor;
  }
  if (references === 0) throw invalid();
  if (cursor < value.length) parts.push({ kind: 'text', text: value.slice(cursor) });
  return parts;
}

const standaloneRunEffect: InputTemplateRunEffect = Effect.runPromiseWith(
  Context.make(References.MinimumLogLevel, 'Info'),
);

function abortable<T>(work: () => Promise<T>, signal: AbortSignal): Effect.Effect<T, InputTemplateFailure> {
  if (signal.aborted) return Effect.fail(new InputTemplateFailure());
  const aborted = Effect.callback<never, InputTemplateFailure>((resume) => {
    const onAbort = (): void => {
      resume(Effect.fail(new InputTemplateFailure()));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
  const task = Effect.tryPromise({
    try: () => {
      signal.throwIfAborted();
      return work();
    },
    catch: () => new InputTemplateFailure(),
  });
  return Effect.raceFirst(task, aborted);
}

function resolutionFailed(): Error {
  // Resolver and renderer exceptions can contain secret values. Never log or chain the original error.
  return new Error('Input template resolution failed');
}

/** Resolves host-declared values as an Effect, then renders them as Liquid data, never as Liquid source. */
function renderInputTemplateEffect(
  parts: readonly InputTemplatePart[],
  options: InputTemplateOptions,
): Effect.Effect<string, InputTemplateFailure> {
  return Effect.gen(function* () {
    let references = 0;
    let bytes = 0;
    // Validate the whole input before the first lookup, including caller-constructed parts.
    for (const part of parts) {
      if (part.kind === 'text' && typeof part.text === 'string') bytes += new TextEncoder().encode(part.text).length;
      else if ((part.kind === 'env' || part.kind === 'secret') && validName(part.name)) references += 1;
      else return yield* Effect.fail(new InputTemplateFailure());
    }
    if (references > MAX_REFERENCES || bytes > MAX_BYTES || parts.length > MAX_REFERENCES * 2 + 1) {
      return yield* Effect.fail(new InputTemplateFailure());
    }
    const values: Record<string, string> = Object.create(null);
    const cache = new Map<string, string>();
    let source = '';
    for (const [index, part] of parts.entries()) {
      if (options.signal.aborted) return yield* Effect.fail(new InputTemplateFailure());
      let value: string;
      if (part.kind === 'text') value = part.text;
      else {
        const key = `${part.kind}.${part.name}`;
        if (cache.has(key)) value = cache.get(key)!;
        else {
          const resolved =
            part.kind === 'env'
              ? yield* Effect.try({ try: () => options.readEnv(part.name), catch: () => new InputTemplateFailure() })
              : yield* abortable(() => options.resolveSecret(part.name), options.signal);
          if (typeof resolved !== 'string' || (part.kind === 'secret' && !resolved)) {
            return yield* Effect.fail(new InputTemplateFailure());
          }
          value = resolved;
          if (part.kind === 'secret') {
            yield* Effect.try({ try: () => options.onResolved(value), catch: () => new InputTemplateFailure() });
          }
          cache.set(key, value);
        }
      }
      bytes += part.kind === 'text' ? 0 : new TextEncoder().encode(value).length;
      if (bytes > MAX_BYTES) return yield* Effect.fail(new InputTemplateFailure());
      values[`v${index}`] = value;
      source += `{{ values.v${index} }}`;
    }
    if (options.signal.aborted) return yield* Effect.fail(new InputTemplateFailure());
    const rendered = yield* Effect.tryPromise({
      try: () => liquid().parseAndRender(source, { values }),
      catch: () => new InputTemplateFailure(),
    });
    if (options.signal.aborted) return yield* Effect.fail(new InputTemplateFailure());
    return rendered;
  }).pipe(Effect.catchDefect(() => Effect.fail(new InputTemplateFailure())));
}

/** Resolves host-declared values, then renders them as Liquid data, never as Liquid source. */
export function renderInputTemplate(
  parts: readonly InputTemplatePart[],
  options: InputTemplateOptions,
): Promise<string> {
  const runEffect = options.runEffect ?? standaloneRunEffect;
  return runEffect(renderInputTemplateEffect(parts, options)).catch(() => {
    throw resolutionFailed();
  });
}

/** Compile a bounded guidance fragment. Only declared scalar slots reach Liquid, never host inputs. */
export function definePromptTemplate<Name extends string>(source: string, names: readonly Name[]) {
  const encoder = new TextEncoder();
  const slots = [...names];
  if (
    typeof source !== 'string' ||
    source.length > MAX_BYTES ||
    encoder.encode(source).length > MAX_BYTES ||
    slots.length > MAX_REFERENCES ||
    new Set(slots).size !== slots.length ||
    slots.some((name) => typeof name !== 'string' || !validName(name))
  ) {
    throw invalid();
  }

  const uses = slots.map(() => 0);
  let references = 0;
  let literalBytes = encoder.encode(source).length;
  // Rewrite even Liquid keywords (such as true) to ordinary data properties before parsing.
  const openings = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}|\{\{|\{%|\$\{/gu;
  const template = source.replace(openings, (match, name: string | undefined) => {
    const index = slots.findIndex((slot) => slot === name);
    if (index < 0 || ++references > MAX_REFERENCES) throw invalid();
    uses[index] = uses[index]! + 1;
    literalBytes -= encoder.encode(match).length;
    return `{{ values.v${index} }}`;
  });
  const parsed = liquid().parse(template);
  return (values: Readonly<Record<Name, string | number | boolean>>): string => {
    if (Object.keys(values).length !== slots.length) throw invalid();
    const data: Record<string, string> = Object.create(null);
    let bytes = literalBytes;
    for (const [index, name] of slots.entries()) {
      if (!Object.hasOwn(values, name)) throw invalid();
      const value = values[name];
      if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) throw invalid();
      const text = String(value);
      if (text.length > MAX_BYTES) throw invalid();
      bytes += encoder.encode(text).length * uses[index]!;
      if (bytes > MAX_BYTES) throw invalid();
      data[`v${index}`] = text;
    }
    return liquid().renderSync(parsed, { values: data });
  };
}

// Model prompt templates: a strict Liquid subset a person may use to reword background model prompts.
// Only trusted scalars from code reach the context, and the locked contract never passes through Liquid.

const PROMPT_TAGS = new Set(['if', 'unless', 'for', 'break', 'continue', 'comment', 'raw']);
const PROMPT_FILTERS = new Set(['default', 'join', 'size', 'upcase', 'downcase', 'strip']);
const PROMPT_MARKUP = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/gu;
const PROMPT_FORBIDDEN_NAME = /(?:^|[^A-Za-z0-9_$])(?:__proto__|prototype|constructor)(?![A-Za-z0-9_$])/u;
const PROMPT_CACHE_LIMIT = 256;
let promptEngine: Liquid | undefined;

/** Built on first use. Every tag and filter outside the allowlist is removed, so parsing refuses it. */
function promptLiquid(): Liquid {
  if (promptEngine) return promptEngine;
  const engine = new Liquid({
    strictVariables: true,
    strictFilters: true,
    ownPropertyOnly: true,
    lenientIf: true,
    templates: {},
    dynamicPartials: false,
    parseLimit: MAX_BYTES,
    renderLimit: 100,
    memoryLimit: 4_000_000,
  });
  const tags = engine.tags as Record<string, unknown>;
  for (const name of Object.keys(tags)) if (!PROMPT_TAGS.has(name)) delete tags[name];
  const filters = engine.filters as Record<string, unknown>;
  for (const name of Object.keys(filters)) if (!PROMPT_FILTERS.has(name)) delete filters[name];
  promptEngine = engine;
  return engine;
}

/** Short, stable, non-cryptographic hash for cache keys and revisions. */
export function promptTextHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function promptMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Liquid messages name tags, filters and variables, never context values. Keep them short.
  return message.split('\n')[0]!.slice(0, 200);
}

// Keep Liquid's mutable syntax trees private. Never memoize rendered context or validation results.
export function createPromptTemplates() {
  const parse = createPromptParser();
  return {
    composePrompt: <C extends ModelPromptContext>(
      definition: ModelPromptDefinition<C>,
      context: C,
      layers: PromptLayerOverrides,
    ) => composePrompt(definition, context, layers, parse),
    validatePromptTemplate: (
      template: string,
      variables: Parameters<typeof validatePromptTemplate>[1],
      sample: ModelPromptContext,
    ) => validatePromptTemplate(template, variables, sample, parse),
  };
}

function createPromptParser() {
  const promptCache = new Map<string, Template[]>();
  return function parsePrompt(source: string): Template[] {
    const cached = promptCache.get(source);
    if (cached) return cached;
    const parsed = promptLiquid().parse(source);
    if (promptCache.size >= PROMPT_CACHE_LIMIT) promptCache.delete(promptCache.keys().next().value!);
    promptCache.set(source, parsed);
    return parsed;
  };
}

function promptData(context: ModelPromptContext): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(context)) data[name] = Array.isArray(value) ? [...value] : value;
  return data;
}

function renderPrompt(
  source: string,
  context: ModelPromptContext,
  parsePrompt: ReturnType<typeof createPromptParser>,
): string {
  const rendered = promptLiquid().renderSync(parsePrompt(source), promptData(context)) as string;
  if (new TextEncoder().encode(rendered).length > MAX_BYTES) throw new Error('Rendered prompt is larger than 64 KiB.');
  return rendered;
}

/**
 * Check a model prompt template, in order: size, prototype names, `${`, parse with only the allowed tags and
 * filters, variables declared by the definition, and a render with the sample values.
 */
export function validatePromptTemplate(
  template: string,
  variables: readonly string[],
  sample: ModelPromptContext,
  parsePrompt = createPromptParser(),
): ModelPromptValidation {
  if (typeof template !== 'string') return { ok: false, error: 'The template must be text.' };
  if (template.length > MAX_BYTES || new TextEncoder().encode(template).length > MAX_BYTES)
    return { ok: false, error: 'The template is larger than 64 KiB.' };
  for (const markup of template.match(PROMPT_MARKUP) ?? [])
    if (PROMPT_FORBIDDEN_NAME.test(markup))
      return { ok: false, error: 'The template uses a reserved name (__proto__, prototype or constructor).' };
  if (template.includes('${'))
    return { ok: false, error: 'The template uses ${, which is not supported. Use {{ name }}.' };
  let parsed: Template[];
  try {
    parsed = parsePrompt(template);
  } catch (error) {
    return {
      ok: false,
      error: `The template does not parse or uses a tag or filter outside the allowed set: ${promptMessage(error)}`,
    };
  }
  let used: string[];
  try {
    used = promptLiquid()
      .globalVariablesSync(parsed)
      .map((name) => String(name));
  } catch (error) {
    return { ok: false, error: `The template variables could not be read: ${promptMessage(error)}` };
  }
  const declared = new Set(variables);
  const unknown = [...new Set(used.filter((name) => !declared.has(name)))];
  if (unknown.length)
    return {
      ok: false,
      error: `Unknown variables: ${unknown.join(', ')}. Allowed: ${variables.join(', ') || 'none'}.`,
    };
  try {
    renderPrompt(template, sample, parsePrompt);
  } catch (error) {
    return { ok: false, error: `The template failed a test render: ${promptMessage(error)}` };
  }
  return { ok: true };
}

/** The override that wins, from the highest layer: host (the person's own config), then workspace. */
export interface PromptLayerOverrides {
  readonly host?: ModelPromptOverride;
  readonly workspace?: ModelPromptOverride;
}

function joinPrompt(editable: string, locked: string): string {
  const head = editable.trimEnd();
  return head ? `${head}\n\n${locked}` : locked;
}

/**
 * Build the final prompt: the editable part (default, appended override or replaced) and then the locked
 * contract, always last. A bad override never throws: the default runs and the result says `fallback`.
 */
export function composePrompt<C extends ModelPromptContext>(
  definition: ModelPromptDefinition<C>,
  context: C,
  layers: PromptLayerOverrides = {},
  parsePrompt = createPromptParser(),
): ModelPromptComposition {
  const locked = definition.locked(context);
  const revisionOf = (source: string, editable: string) =>
    `${definition.id}@${definition.version}:${source}:${promptTextHash(editable)}`;
  const defaultText = renderPrompt(definition.defaultTemplate, context, parsePrompt);
  const winner = layers.host ? ('host' as const) : layers.workspace ? ('workspace' as const) : undefined;
  const override = winner ? layers[winner] : undefined;
  if (!winner || !override)
    return { text: joinPrompt(defaultText, locked), source: 'default', revision: revisionOf('default', defaultText) };
  const stale = override.baseVersion !== undefined && override.baseVersion < definition.version ? true : undefined;
  const fallback = (warning: string): ModelPromptComposition => ({
    text: joinPrompt(defaultText, locked),
    source: 'fallback',
    revision: revisionOf('fallback', defaultText),
    warning,
    ...(stale ? { stale } : {}),
  });
  const checked = validatePromptTemplate(override.template, definition.variables, definition.sample, parsePrompt);
  if (!checked.ok)
    return fallback(`The ${winner} override for ${definition.id} is invalid, so the default ran. ${checked.error}`);
  let rendered: string;
  try {
    rendered = renderPrompt(override.template, context, parsePrompt);
  } catch (error) {
    return fallback(
      `The ${winner} override for ${definition.id} failed to render, so the default ran: ${promptMessage(error)}`,
    );
  }
  if (!rendered.trim()) return fallback(`The ${winner} override for ${definition.id} is empty, so the default ran.`);
  const editable = override.mode === 'replace' ? rendered : `${defaultText.trimEnd()}\n\n${rendered}`;
  const text = joinPrompt(editable, locked);
  if (new TextEncoder().encode(text).length > MAX_BYTES)
    return fallback(
      `The ${winner} override for ${definition.id} makes the prompt larger than 64 KiB, so the default ran.`,
    );
  return { text, source: winner, revision: revisionOf(winner, editable), ...(stale ? { stale } : {}) };
}
