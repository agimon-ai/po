import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { Cause, Effect, Option, Semaphore } from 'effect';
import { Check, Errors, Meta } from 'typebox/schema';

import type { LlmNamespace, LlmNamespaceOptions, LlmRequest } from './type';

const MAX_INPUT_BYTES = 64 * 1024;
const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CALLS = 8;
const MAX_CONCURRENT = 2;
const DEFAULT_TOKENS = 1024;
const MAX_TOKENS = 4096;
const RESULT_TOOL = 'return_result';
const MODEL = /^[^/\s]+\/\S+$/u;
const META = Meta['http://json-schema.org/draft-07/schema#'];
const DECLARATIONS = `interface LlmRequest {
  prompt: string;
  /** Explicit JSON input only, never the surrounding conversation. */
  input?: unknown;
  system?: string;
  /** provider/modelId; overrides llmModel config and the live session model. */
  model?: string;
  /** Defaults to 1024, maximum 4096. */
  maxTokens?: number;
}
declare const llm: {
  /** One-shot text transform. At most 8 calls per exec, 2 concurrently. */
  complete(request: LlmRequest): Promise<{ text: string; model: string }>;
  /** Object-root JSON Schema (draft 7), local nonrecursive refs only. Invalid output rejects without retry. */
  json(request: LlmRequest & { schema: { type: 'object'; [key: string]: unknown } }): Promise<{ value: Record<string, unknown>; model: string }>;
};`;

function jsonText(value: unknown, limit: number, label: string): string {
  const json = JSON.stringify(value, (_key, item: unknown) => {
    if (
      item === undefined ||
      typeof item === 'function' ||
      typeof item === 'symbol' ||
      typeof item === 'bigint' ||
      (typeof item === 'number' && !Number.isFinite(item))
    ) {
      throw new TypeError(`${label} must be JSON serializable.`);
    }
    return item;
  });
  if (json === undefined) throw new TypeError(`${label} must be JSON serializable.`);
  if (new TextEncoder().encode(json).length > limit) throw new RangeError(`${label} exceeds ${limit} bytes.`);
  return json;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ponytail: draft-7 object schemas and nonrecursive local refs only; broaden after provider/validator coverage exists.
/** Reject unsupported references and recursive schemas before spending tokens or entering the validator. */
function checkedSchema(value: unknown): Record<string, unknown> {
  const schema: unknown = JSON.parse(jsonText(value, MAX_SCHEMA_BYTES, 'LLM schema'));
  if (!object(schema) || schema.type !== 'object') throw new TypeError('LLM schema must have type: object.');
  if (schema.$schema !== undefined && schema.$schema !== 'http://json-schema.org/draft-07/schema#') {
    throw new TypeError('LLM schema supports JSON Schema draft 7 only.');
  }
  if (!Check(META, schema)) throw new TypeError('Invalid LLM JSON Schema.');
  let expanded = 0;
  const visit = (node: unknown, ancestors: readonly object[]): void => {
    if (!object(node)) return;
    // Count expanded paths, not unique nodes: the result validator also follows every reference.
    if (++expanded > 1024) throw new TypeError('LLM schema exceeds 1024 expanded schema nodes.');
    if (ancestors.length > 32 || ancestors.includes(node)) {
      throw new TypeError('LLM schema references must be nonrecursive and at most 32 levels deep.');
    }
    const stack = [...ancestors, node];
    if (node.$dynamicRef !== undefined || node.$recursiveRef !== undefined || node.$id !== undefined) {
      throw new TypeError('LLM schema supports local $ref only, without $id.');
    }
    if (node.$ref !== undefined) {
      if (typeof node.$ref !== 'string' || !node.$ref.startsWith('#/')) {
        throw new TypeError('LLM schema supports local JSON-pointer $ref only.');
      }
      let resolved: unknown = schema;
      for (const segment of node.$ref.slice(2).split('/')) {
        const key = segment.replace(/~1/gu, '/').replace(/~0/gu, '~');
        resolved =
          resolved !== null && typeof resolved === 'object' && Object.hasOwn(resolved, key)
            ? Reflect.get(resolved, key)
            : undefined;
      }
      if (!object(resolved) && typeof resolved !== 'boolean') throw new TypeError('Unresolved LLM schema $ref.');
      visit(resolved, stack);
    }
    for (const key of ['properties', 'patternProperties', 'definitions', '$defs', 'dependencies']) {
      if (object(node[key])) for (const child of Object.values(node[key])) visit(child, stack);
    }
    for (const key of [
      'items',
      'additionalItems',
      'additionalProperties',
      'contains',
      'propertyNames',
      'not',
      'if',
      'then',
      'else',
      'allOf',
      'anyOf',
      'oneOf',
    ]) {
      const child = node[key];
      if (Array.isArray(child)) for (const item of child) visit(item, stack);
      else visit(child, stack);
    }
  };
  visit(schema, []);
  return schema;
}

function request(value: unknown, structured: boolean): LlmRequest & { schema?: Record<string, unknown> } {
  if (!object(value)) throw new TypeError('LLM request must be an object.');
  const allowed = ['prompt', 'input', 'system', 'model', 'maxTokens', ...(structured ? ['schema'] : [])];
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new TypeError('Unknown LLM request field.');
  if (typeof value.prompt !== 'string' || !value.prompt.trim())
    throw new TypeError('LLM prompt must be nonempty text.');
  if (value.system !== undefined && typeof value.system !== 'string') throw new TypeError('LLM system must be text.');
  if (
    value.model !== undefined &&
    (typeof value.model !== 'string' || !MODEL.test(value.model) || value.model.length > 256)
  ) {
    throw new TypeError('LLM model must be provider/modelId.');
  }
  if (
    value.maxTokens !== undefined &&
    (!Number.isInteger(value.maxTokens) || Number(value.maxTokens) < 1 || Number(value.maxTokens) > MAX_TOKENS)
  ) {
    throw new RangeError(`LLM maxTokens must be an integer from 1 to ${MAX_TOKENS}.`);
  }
  return {
    prompt: value.prompt,
    ...(value.input === undefined ? {} : { input: value.input }),
    ...(value.system === undefined ? {} : { system: value.system as string }),
    ...(value.model === undefined ? {} : { model: value.model as string }),
    ...(value.maxTokens === undefined ? {} : { maxTokens: value.maxTokens as number }),
    ...(structured ? { schema: checkedSchema(value.schema) } : {}),
  };
}

/** Explicit data transforms over the host's guarded completions, never a tool-using agent. */
export function createLlmNamespace(options: LlmNamespaceOptions): PoCodemodeNamespace {
  const { context } = options;
  return {
    name: 'llm',
    access: { effect: 'read' },
    summary:
      'One-shot LLM text and schema-validated JSON transforms. Explicit input only, bounded calls, no tools or retries.',
    declarations: DECLARATIONS,
    portable: true,
    bind(run) {
      if (run.sessionId !== context.sessionId) throw new Error('LLM namespace belongs to another session.');
      let disposed = false;
      let calls = 0;
      const slots = Semaphore.makeUnsafe(MAX_CONCURRENT);
      run.onDispose(() => {
        disposed = true;
      });
      const available = (): void => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('LLM namespace run is disposed.');
      };
      const call = async (
        input: unknown,
        structured: boolean,
      ): Promise<{ text: string; model: string } | { value: unknown; model: string }> => {
        available();
        if (calls >= MAX_CALLS) throw new RangeError(`At most ${MAX_CALLS} LLM calls per exec.`);
        const program = Effect.suspend(() => {
          const params = request(input, structured);
          const userInput =
            params.input === undefined
              ? params.prompt
              : `${params.prompt}\n\nInput (JSON):\n${jsonText(params.input, MAX_INPUT_BYTES, 'LLM input')}`;
          const systemPrompt = `${params.system ?? 'Transform only the explicit input according to the request.'}${structured ? '\nCall return_result exactly once with the result. Do not call other tools.' : ''}`;
          if (new TextEncoder().encode(systemPrompt + userInput).length > MAX_INPUT_BYTES)
            throw new RangeError('LLM prompt and input exceed 65536 bytes.');
          const started = Date.now();
          let model: string | undefined;
          let tokens: number | undefined;
          const record = (ok: boolean, error?: string): void =>
            run.record?.({
              name: structured ? 'llm.json' : 'llm.complete',
              tool: 'llm',
              args: { ...(model ? { model } : {}), maxTokens: params.maxTokens ?? DEFAULT_TOKENS },
              ok,
              ms: Date.now() - started,
              ...(error === undefined ? {} : { error }),
              ...(tokens === undefined ? {} : { result: { content: [], details: { totalTokens: tokens } } }),
            });
          return Effect.gen(function* () {
            const config = yield* Effect.promise(() => options.config());
            const current =
              params.model || config.llmModel
                ? undefined
                : ((yield* Effect.promise(async () => context.session.readModelSettings?.()))?.model ?? context.model);
            model = params.model ?? config.llmModel ?? (current ? `${current.provider}/${current.id}` : undefined);
            available();
            if (!model || !context.textCompletion?.available(model))
              throw new Error(`LLM model is unavailable${model ? `: ${model}` : ''}.`);
            if (structured ? !context.toolCompletion : !context.textCompletion)
              throw new Error('LLM completion is unavailable on this host.');
            if (calls >= MAX_CALLS) throw new RangeError(`At most ${MAX_CALLS} LLM calls per exec.`);
            calls += 1;
            const completion = {
              systemPrompt,
              input: userInput,
              maxTokens: params.maxTokens ?? DEFAULT_TOKENS,
              signal: run.signal,
              recordUsage: true,
            };
            if (!structured) {
              const text = yield* Effect.promise(() => context.textCompletion!.complete(model!, completion));
              available();
              jsonText(text, MAX_OUTPUT_BYTES, 'LLM output');
              record(true);
              return { text, model };
            }
            const schema = params.schema!;
            const response = yield* Effect.promise(() =>
              context.toolCompletion!.complete(model!, {
                ...completion,
                tools: [
                  {
                    name: RESULT_TOOL,
                    description: 'Return the requested structured result.',
                    parameters: schema as PoHeadlessTool['parameters'],
                  },
                ],
              }),
            );
            tokens = response.usage.totalTokens;
            available();
            if (response.toolCalls.length !== 1 || response.toolCalls[0]?.name !== RESULT_TOOL)
              throw new Error('LLM must return exactly one return_result call.');
            const value: unknown = JSON.parse(
              jsonText(response.toolCalls[0].arguments, MAX_OUTPUT_BYTES, 'LLM output'),
            );
            if (!Check(schema, value)) {
              const [, errors] = Errors(schema, value);
              throw new TypeError(`LLM result failed schema validation: ${errors[0]?.message ?? 'invalid result'}`);
            }
            record(true);
            return { value, model };
          }).pipe(
            Effect.onError((cause) =>
              Effect.sync(() => {
                const error = Cause.squash(cause);
                record(false, error instanceof Error ? error.message : String(error));
              }),
            ),
          );
        });
        const result = await options.run(program.pipe(slots.withPermitsIfAvailable(1)));
        if (Option.isNone(result)) throw new RangeError(`At most ${MAX_CONCURRENT} concurrent LLM calls per exec.`);
        return result.value;
      };
      return {
        complete: (input) => call(input, false) as Promise<{ text: string; model: string }>,
        json: (input) => call(input, true) as Promise<{ value: unknown; model: string }>,
      } satisfies LlmNamespace;
    },
  };
}
