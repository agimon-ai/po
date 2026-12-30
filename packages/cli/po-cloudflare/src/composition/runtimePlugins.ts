// Runtime plugins: a wrapping host installs them after the Worker is built. Their hooks and tools run in a
// stateless dynamic Worker the host loads; this session only forwards JSON to it and keeps all state itself.
import type { PoHeadlessResource, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import {
  defineContribution,
  defineEffectServerPlugin,
  defineRoot,
  type PoEffectServerPlugin,
} from '@agimon-ai/po-core/pluginAbi';
import {
  type LoadedServerPackage,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import type { TSchema } from 'typebox';

/** The hook events whose input and result cross a Worker boundary as JSON. */
export const RUNTIME_PLUGIN_HOOKS = [
  'context',
  'before_agent_start',
  'tool_call',
  'tool_result',
  'operation_before',
  'operation_after',
] as const;
export type RuntimePluginHook = (typeof RUNTIME_PLUGIN_HOOKS)[number];

export interface RuntimePluginTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the tool's input. */
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Offered only while the session is in Help mode. */
  readonly helpOnly?: boolean;
}

export interface RuntimePlugin {
  readonly name: string;
  /** Host-measured complete remote runtime graph revision. Absent is explicitly unknown. */
  readonly contentRevision?: string;
  readonly hooks: readonly RuntimePluginHook[];
  readonly tools: readonly RuntimePluginTool[];
  /** Host-created capability adapters requiring the real per-invocation client context, never downloaded tools. */
  readonly headlessTools?: readonly PoHeadlessTool[] | ((scope: PoServerScopeService) => readonly PoHeadlessTool[]);
  readonly headlessResources?: readonly PoHeadlessResource[];
  /** Host-owned adapters bound to the primary session must not follow workflow children. */
  readonly primarySessionOnly?: true;
  /** Runs hook `index` or tool `name` where the plugin's code lives. Input and result are JSON. */
  call(
    request: { kind: 'hook'; index: number; event: unknown } | { kind: 'tool'; name: string; input: unknown },
    signal?: AbortSignal,
  ): Promise<unknown>;
}

interface SessionSurfaces {
  readonly resources?: readonly unknown[] | undefined;
  readonly hooks?: readonly unknown[];
  readonly tools?: readonly unknown[];
}

/** A session-only plugin whose surfaces are built from the session scope when the level mounts. */
function sessionPlugin(name: string, build: (scope: PoServerScopeService) => SessionSurfaces): PoEffectServerPlugin {
  const root = defineRoot(
    Effect.gen(function* () {
      return build(yield* PO_SERVER_SCOPE_CONTRACT);
    }),
  );
  const field = (pick: (surfaces: SessionSurfaces) => readonly unknown[] | undefined) =>
    defineContribution(Effect.map(root.tag, (surfaces) => [...(pick(surfaces) ?? [])]));
  return defineEffectServerPlugin({
    name,
    session: {
      roots: [root],
      contributions: {
        resources: [field((surfaces) => surfaces.resources)],
        hooks: [field((surfaces) => surfaces.hooks)],
        tools: [field((surfaces) => surfaces.tools)],
      },
    },
  });
}

const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value ?? null));

const proxy = (
  packageName: string,
  plugin: LoadedServerPackage['plugin'],
  contentRevision: string | null = null,
): LoadedServerPackage => ({
  retained: true,
  initiallyEligible: true,
  declaration: {
    packageName,
    contentRevision: contentRevision && /^[a-f0-9]{64}$/.test(contentRevision) ? contentRevision : null,
    entry: './runtime-plugin',
    module: packageName,
    scopes: ['session'],
    // A plugin installed at runtime must never keep a session from starting.
    required: false,
    owners: [{ preset: 'default', layer: 'default' }],
  },
  plugin,
});

/** Validate the JSON-only operation result. Rich approval callbacks cannot cross the Worker boundary. */
function operationResult(value: unknown, event: RuntimePluginHook): Record<string, unknown> | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an operation result object');
  const result = value as Record<string, unknown>;
  const allowed =
    event === 'operation_before'
      ? ['args', 'block', 'terminate', 'notes', 'meta']
      : ['block', 'terminate', 'notes', 'result'];
  if (Object.keys(result).some((key) => !allowed.includes(key)))
    throw new Error('Unsupported operation result field. Rich callbacks and approval are unsupported');
  if ('args' in result && !Array.isArray(result.args)) throw new Error('Operation args must be an array');
  if ('terminate' in result && typeof result.terminate !== 'boolean') throw new Error('Invalid operation terminate');
  if ('notes' in result && (!Array.isArray(result.notes) || result.notes.some((note) => typeof note !== 'string')))
    throw new Error('Operation notes must be strings');
  if ('meta' in result && (!result.meta || typeof result.meta !== 'object' || Array.isArray(result.meta)))
    throw new Error('Operation meta must be an object');
  if ('block' in result) {
    const block = result.block as Record<string, unknown> | null;
    if (
      !block ||
      typeof block !== 'object' ||
      Array.isArray(block) ||
      typeof block.reason !== 'string' ||
      ('code' in block && typeof block.code !== 'string') ||
      ('terminate' in block && typeof block.terminate !== 'boolean') ||
      Object.keys(block).some((key) => !['reason', 'code', 'terminate'].includes(key))
    )
      throw new Error('Invalid operation block');
  }
  return result;
}

/**
 * One compiled proxy package per installed plugin. Legacy failing hooks are reported and skipped.
 * Operation hook failures return a block, since throwing would make the core dispatcher skip the policy.
 * With any plugin mounted, a last package tells the session each time a turn ends, which is when it may reload a
 * changed plugin set.
 */
export async function runtimePluginPackages(
  plugins: readonly RuntimePlugin[],
  onNotice: (message: string) => void,
  onSettled: () => void,
): Promise<(LoadedServerPackage & { primarySessionOnly?: true })[]> {
  if (plugins.length === 0) return [];
  // Replaced only after the build measures the emitted Worker graph. Source-only hosts remain unverified.
  const adapterRevision = '__PO_MEASURED_RUNTIME_REVISION__';
  const measured = /^[a-f0-9]{64}$/;
  const revisionFor = async (implementation: string | undefined): Promise<string | null> => {
    if (!measured.test(adapterRevision) || !implementation || !measured.test(implementation)) return null;
    const bytes = new TextEncoder().encode(JSON.stringify([adapterRevision, implementation]));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  return [
    ...(await Promise.all(
      plugins.map(async (plugin) => {
        const packageName = `po-runtime-plugin-${plugin.name}`;
        return {
          primarySessionOnly: plugin.primarySessionOnly,
          ...proxy(
            packageName,
            sessionPlugin(packageName, (scope) => ({
              resources: plugin.headlessResources,
              hooks: plugin.hooks.map((event, index) => ({
                event,
                handle: async (input: unknown) => {
                  try {
                    // Detached JSON only: live objects never reach the plugin, and only a plain object comes back.
                    const operation = event === 'operation_before' || event === 'operation_after';
                    // Select only wire fields. Never serialize live services, callbacks or runtime context.
                    const source = input as Record<string, unknown>;
                    const wire = operation
                      ? Object.fromEntries(
                          [
                            'operation',
                            'callId',
                            'parentCallId',
                            'args',
                            'caller',
                            'background',
                            'interaction',
                            'facts',
                            'content',
                            'outcome',
                            'result',
                            'beforeMeta',
                          ]
                            .filter((key) => key in source)
                            .map((key) => [key, source[key]]),
                        )
                      : input;
                    const result = await plugin.call({
                      kind: 'hook',
                      index,
                      event: JSON.parse(JSON.stringify(wire)),
                    });
                    if (operation) return operationResult(result, event);
                    return result !== null && typeof result === 'object' && !Array.isArray(result) ? result : undefined;
                  } catch (error) {
                    onNotice(
                      `Plugin ${plugin.name} ${event} hook failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                    return event === 'operation_before' || event === 'operation_after'
                      ? {
                          block: {
                            code: 'operation/runtime-plugin-failed',
                            reason: `Plugin ${plugin.name} ${event} failed. Operation policy unavailable.`,
                          },
                        }
                      : undefined;
                  }
                },
              })),
              tools: [
                ...(typeof plugin.headlessTools === 'function'
                  ? plugin.headlessTools(scope)
                  : (plugin.headlessTools ?? [])),
                ...plugin.tools.map((tool) => ({
                  kind: 'tool' as const,
                  ...(tool.helpOnly ? { when: PO_HELP_WHEN } : {}),
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters as TSchema,
                  // A thrown error becomes the tool's error result in the host's tool wrapper.
                  execute: async (input: unknown, execution: { signal?: AbortSignal }) => ({
                    content: [
                      {
                        type: 'text' as const,
                        text: text(await plugin.call({ kind: 'tool', name: tool.name, input }, execution.signal)),
                      },
                    ],
                  }),
                })),
              ],
            })),
            await revisionFor(plugin.contentRevision),
          ),
        };
      }),
    )),
    proxy(
      'po-runtime-plugin-reload',
      sessionPlugin('po-runtime-plugin-reload', () => ({
        hooks: [{ event: 'agent_settled', handle: () => onSettled() }],
      })),
      adapterRevision,
    ),
  ];
}
