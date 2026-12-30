import type { JsonObject } from '@agimon-ai/po-agent';
import type { AsyncContextCarrier } from '@agimon-ai/po-di/lifecycle';
import type { Semaphore } from 'effect';

import {
  type PoChildSessionHooks,
  type PoChildSessionIntercom,
  type PoChildSessionRequest,
  type PoChildSessionTool,
  type PoChildSessionMcpTool,
} from '../../../exports/childSession';
import type { PoCodemodeEffect } from '../../../schemas/codemode';
import { dropInvalidImages, type PoHeadlessContent } from '../../../schemas/headless';
import { type DirectHarnessRuntime, type DirectHarnessRuntimeOptions } from '../../../server/directHarnessRuntime';
import {
  createNativeToolFactories,
  NATIVE_TOOL_EFFECTS,
  NATIVE_TOOL_FACTORIES,
  type NativeToolFactoryOptions,
} from '../../../services/nativeChildTools';
import type { PoChildAgentSpecResolver } from './agentSpec';
import { childRuntime } from './headlessChildRuntime';
import type { RemoteChildBinding } from './remoteChild';

export type DirectHarnessTool = Parameters<DirectHarnessRuntime['replaceTools']>[0][number];

export interface ChildCodeBinding {
  readonly forkReadonly?: true;
  readonly allowedMembers?: Readonly<Record<string, readonly string[]>>;
  readonly restrictedTools: readonly string[];
  readonly childCwd: string;
  readonly childEnvironment: PoChildSessionRequest['environment'];
  readonly childAllows: (name: string) => boolean;
  /** The child's effect ceiling for declarative code-mode members, intersected with the parent's. */
  readonly childAllowsEffect?: (effect: PoCodemodeEffect) => boolean;
  /** Declarative portable members (`ns.member`) the parent offered and the child policy admits. */
  readonly childAllowsMember?: (fullName: string) => boolean;
}

export type BorrowedHarnessTool = DirectHarnessTool & { readonly effect?: PoCodemodeEffect };

/** What a child may borrow from its parent session. */
export interface PoChildParentTools {
  readonly childRun?: AsyncContextCarrier<Pick<PoChildSessionRequest, 'parentSessionId' | 'runId' | 'agent'>>;
  /** Already adapted, and already without the tools marked main-agent-only. */
  readonly tools: readonly DirectHarnessTool[];
  /** Present only while the session code-mode catalog is installed. */
  readonly codeMode?: {
    readonly operations: readonly string[];
    readonly bounded: boolean;
    /** Declarative portable child-safe namespaces or dotted members (`ns` or `ns.member`) the parent offers. */
    readonly members?: readonly string[];
  };
  readonly bindChild?: (toolNames: readonly string[], binding?: ChildCodeBinding) => readonly DirectHarnessTool[];
  /** The parent's current restrictions, by tool name. */
  readonly allows: (name: string) => boolean;
  /** The parent's current effect restrictions. Absent means no effect restriction. */
  readonly allowsEffect?: (effect: PoCodemodeEffect) => boolean;
  /** The parent's live check for one declarative member. Absent means only the offered list applies. */
  readonly childAllowsMember?: (fullName: string) => boolean;
}

/** Whether `fullName` (`ns.member`) is covered by an offered `ns` or `ns.member` entry. */
export function offersMember(members: ReadonlySet<string>, fullName: string): boolean {
  if (members.has(fullName)) return true;
  for (let dot = fullName.lastIndexOf('.'); dot > 0; dot = fullName.lastIndexOf('.', dot - 1))
    if (members.has(fullName.slice(0, dot))) return true;
  return false;
}

export interface HeadlessChildSessionServiceOptions extends Readonly<
  Pick<NativeToolFactoryOptions, 'fs' | 'path' | 'spawn'>
> {
  readonly warnChild?: (message: string, error: unknown) => void;
  readonly remoteChild?: RemoteChildBinding;
  readonly cwd: string;
  /** The parent session's runtime: every child is one more lane of its Harness. */
  readonly runtime: DirectHarnessRuntime;
  /** Resolve the current session's child hooks at spawn and invocation time. */
  readonly hooks?: () => PoChildSessionHooks | undefined;
  /** Resolve the current session's MCP dispatcher at spawn and invocation time. */
  readonly mcpTool?: () => PoChildSessionMcpTool | undefined;
  readonly subscribeMcpTool?: (listener: () => void) => () => void;
  /**
   * The parent's Po tools and restrictions, read when a child starts. A child borrows the tools unless they are
   * main-agent-only, and is never given a tool its parent is denied, such as `edit` while the parent is planning.
   */
  readonly parentTools?: () => PoChildParentTools | undefined;
  /** Resolves optional preset, mode, plugins and profile on a child request into lane restrictions. */
  readonly agentSpecResolver?: PoChildAgentSpecResolver;
  /** Host-wide concurrency semaphore capping simultaneous child turns (defaults to 20). */
  readonly turnSemaphore?: Semaphore.Semaphore;
  /** Bounded drain timeout when closing active child lanes. */
  readonly drainTimeoutMs?: number;
  readonly now?: () => number;
}

export async function installIntercom(
  runtime: DirectHarnessRuntime,
  intercom: PoChildSessionIntercom | undefined,
  tools: DirectHarnessTool[],
  inputRequestId: string,
): Promise<void> {
  if (!intercom) return;
  const tool = intercom.bindRuntime(childRuntime(runtime, inputRequestId, undefined));
  const adapted: DirectHarnessTool = {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as never,
    execute: async (operationId, params, onUpdate, _toolContext, _invocation, context) => {
      const result = await tool.execute(
        operationId,
        params,
        context.abortSignal ?? new AbortController().signal,
        (partial) => onUpdate({ content: partial.content as never, details: partial.details }),
      );
      return { content: result.content as never, details: result.details, isError: result.isError };
    },
  };
  tools.push(adapted);
  await runtime.replaceTools(tools);
}

export function hasConfiguredValues(value: readonly string[] | undefined): boolean {
  return value !== undefined && value.length > 0;
}

export type NativeCodingTool = ReturnType<(typeof NATIVE_TOOL_FACTORIES)[keyof typeof NATIVE_TOOL_FACTORIES]>;

export function adaptNativeTool(tool: NativeCodingTool | PoChildSessionTool): DirectHarnessTool {
  const prompt = tool as (NativeCodingTool | PoChildSessionTool) & {
    promptSnippet?: string;
    promptGuidelines?: string[];
    executionMode?: string;
  };
  return {
    name: tool.name,
    description: prompt.description,
    ...(prompt.executionMode === 'parallel' || prompt.executionMode === 'sequential'
      ? { executionMode: prompt.executionMode }
      : {}),
    label: 'label' in tool ? tool.label : tool.name,
    parameters: tool.parameters as never,
    ...('prepareArguments' in tool && typeof tool.prepareArguments === 'function'
      ? { prepareArguments: (args: unknown) => tool.prepareArguments!(args) as never }
      : {}),
    async execute(toolCallId, parameters, onUpdate, _toolContext, _invocation, context) {
      const execute = tool.execute as (
        id: string,
        params: unknown,
        signal: AbortSignal,
        update: (result: { content: unknown; details?: unknown }) => void,
      ) => Promise<{ content: unknown; details?: unknown; isError?: boolean }>;
      const result = await execute(
        toolCallId,
        parameters,
        context.abortSignal ?? new AbortController().signal,
        (partial) => onUpdate({ content: partial.content as never, details: partial.details }),
      );
      if (result.isError) {
        const content = result.content as PoChildSessionToolResultContent;
        throw new Error(
          content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n') || 'MCP tool failed.',
        );
      }
      return {
        content: dropInvalidImages(result.content as PoHeadlessContent[]) as never,
        details: result.details,
      };
    },
  };
}

const EFFECTS: readonly PoCodemodeEffect[] = ['read', 'session', 'write'];

export type PoChildSessionToolResultContent = Awaited<ReturnType<PoChildSessionTool['execute']>>['content'];

/** Validate and project native fields before the child conversation is created. */
export function composeDirectHarnessRequestOptions(
  request: PoChildSessionRequest,
  resolveMcpTool?: () => PoChildSessionMcpTool | undefined,
  validateRequired = true,
  parent?: PoChildParentTools,
  nativeOptions: NativeToolFactoryOptions = {},
): Pick<DirectHarnessRuntimeOptions, 'systemPrompt' | 'tools' | 'activeToolNames'> &
  Pick<PoChildSessionRequest, 'codeModeOperations'> & {
    /** Declarative members (`ns` / `ns.member`) offered to a remote child; live checks still apply. */
    readonly codeModeMembers?: readonly string[];
    /** Effects granted to a remote child's declarative members. */
    readonly codeModeEffects?: readonly PoCodemodeEffect[];
  } {
  const unsupported = [
    ...(hasConfiguredValues(request.extensions) ? ['extensions'] : []),
    ...(hasConfiguredValues(request.subagentOnlyExtensions) ? ['subagentOnlyExtensions'] : []),
    ...(hasConfiguredValues(request.capabilityCeiling?.allowedExternalProfiles) ? ['allowedExternalProfiles'] : []),
  ];
  if (unsupported.length > 0) {
    throw new Error(
      `Native child session configuration is unsupported by the direct harness: ${unsupported.join(', ')}`,
    );
  }

  const mode = parent?.codeMode;
  // Workers have no local factories. A named file operation may still be provided by
  // the selected portable namespace. Never infer extra default operations on Workers.
  const isOperation = (name: string) =>
    Object.hasOwn(NATIVE_TOOL_FACTORIES, name) || mode?.operations.includes(name) === true;
  const isMcp = (name: string) => name === 'mcp' || name === 'mcp_use';
  const parentAllows = (name: string) => parent?.allows(name) !== false;
  const parentMcp = (parent?.tools ?? []).filter((tool) => isMcp(tool.name));
  const parentMcpDenied = () => parentMcp.length > 0 && parentMcp.every((tool) => !parentAllows(tool.name));
  const requested = [
    ...new Set(
      request.tools ?? [
        ...Object.keys(NATIVE_TOOL_FACTORIES),
        ...parentMcp.filter((tool) => parentAllows(tool.name)).map((tool) => tool.name),
      ],
    ),
  ];
  const excluded = new Set(request.excludeTools ?? []);
  const ceiling = request.capabilityCeiling;
  const allowed = ceiling?.allowedTools;
  // The parent's Po tools: code mode, skills and the rest. A native tool of the same name wins, and an agent that
  // lists its tools gets only the Po tools it lists.
  const borrowable = (parent?.tools ?? []).filter(
    (tool) =>
      !isOperation(tool.name) &&
      !isMcp(tool.name) &&
      (request.tools === undefined ? !('explicitChildOnly' in tool) : requested.includes(tool.name)),
  );
  const isBorrowable = (name: string) => borrowable.some((tool) => tool.name === name);
  const mcpDenied =
    parentMcpDenied() ||
    (ceiling !== undefined && ceiling.allowMcpTools !== true) ||
    (allowed !== undefined && allowed.every(isOperation)) ||
    [...excluded].some(isMcp);
  const wantsMcp =
    !mcpDenied &&
    (requested.some(isMcp) ||
      hasConfiguredValues(request.mcpDirectTools) ||
      requested.some((name) => !isOperation(name) && !isBorrowable(name)));
  const provider = wantsMcp ? resolveMcpTool?.() : undefined;
  const catalog = provider?.catalog;
  const snapshot = catalog?.snapshot() ?? [];
  const expand = (values: readonly string[]) =>
    new Set(values.flatMap((name) => (isMcp(name) ? snapshot.map((tool) => tool.name) : [name])));
  const grants = allowed === undefined ? undefined : expand(allowed);
  const denied = expand([...excluded]);
  const selected = expand(requested);
  if (request.mcpDirectTools?.length) {
    const selectors = new Set(catalog?.resolveSelectors(request.mcpDirectTools) ?? []);
    for (const tool of snapshot) {
      if (!selectors.has(tool.name)) selected.delete(tool.name);
      else if (request.tools === undefined) selected.add(tool.name);
    }
  }
  // Effects: an explicit ceiling admits only its effects (undeclared tools fail closed), always within the parent's.
  const ceilingEffects = ceiling?.effects;
  const parentEffect = (effect: PoCodemodeEffect) => parent?.allowsEffect?.(effect) !== false;
  const toolEffectAllowed = (effect: PoCodemodeEffect | undefined) =>
    effect === undefined
      ? ceilingEffects === undefined
      : (ceilingEffects === undefined || ceilingEffects.includes(effect)) && parentEffect(effect);
  const nativeNames = requested.filter(
    (name) =>
      isOperation(name) &&
      !denied.has(name) &&
      (grants === undefined || grants.has(name)) &&
      parentAllows(name) &&
      toolEffectAllowed(NATIVE_TOOL_EFFECTS[name]),
  );
  // The carrier pair is gated per member inside exec, so its own (undeclared) effect never drops it.
  const borrowed = borrowable.filter(
    (tool) =>
      !denied.has(tool.name) &&
      (grants === undefined || grants.has(tool.name)) &&
      parentAllows(tool.name) &&
      (['discover', 'exec'].includes(tool.name) || toolEffectAllowed((tool as BorrowedHarnessTool).effect)),
  );
  const direct = mcpDenied
    ? []
    : snapshot.filter(
        (tool) =>
          selected.has(tool.name) &&
          !denied.has(tool.name) &&
          (grants === undefined || grants.has(tool.name)) &&
          parentAllows(tool.name),
      );
  const unknown = requested.filter(
    (name) =>
      !isOperation(name) &&
      !isMcp(name) &&
      !isBorrowable(name) &&
      !snapshot.some((tool) => tool.name === name) &&
      !denied.has(name) &&
      (grants === undefined || grants.has(name)),
  );
  if (unknown.length > 0 && validateRequired)
    throw new Error(`Native child session requested unknown direct harness tools: ${unknown.join(', ')}`);
  const pair = ['discover', 'exec'];
  // Resolve operations before projecting the model surface. An allowlist is a ceiling on
  // operations, not permission to run the parent's general-purpose script environment.
  const operations = [...nativeNames, ...borrowed.map((tool) => tool.name)];
  const members = new Set(mode?.members ?? []);
  const replaced = new Set(nativeNames.filter((name) => mode?.operations.includes(name)));
  const useCode =
    request.requireCodeMode || (mode && (replaced.size > 0 || operations.some((name) => pair.includes(name))));
  let binding: ChildCodeBinding | undefined;
  if (useCode) {
    for (const name of request.codeModeOperations ?? []) {
      if (nativeNames.includes(name) && !replaced.has(name))
        throw new Error('Child code mode no longer provides ' + name + '.');
    }
    if (!mode?.bounded || !parent?.bindChild)
      throw new Error('Child code mode requires a bounded script runner and child binding.');
    // The carrier pair: `discover` and `exec` are how a child reaches replaced native operations and declarative
    // members, so code mode adds them even when the child did not list them. They grant nothing by themselves: every
    // member inside is gated by childAllows / childAllowsMember and re-verified against the parent before it runs.
    for (const name of pair) {
      const tool = parent.tools.find((candidate) => candidate.name === name);
      if (!tool || denied.has(name) || !parentAllows(name))
        throw new Error('Child code mode requires ' + name + ', but it is unavailable or denied by policy.');
      if (!operations.includes(name)) {
        operations.push(name);
        borrowed.push(tool);
      }
    }
    const { WORKFLOW_DECISION_FILE: _decision, ...environment } = request.environment;
    binding = {
      restrictedTools: Object.freeze([...replaced]),
      childCwd: request.cwd,
      childEnvironment: Object.freeze(environment),
      childAllows: (name) => replaced.has(name) && parentAllows(name) && pair.every(parentAllows),
      childAllowsEffect: (effect) =>
        allowed?.length !== 0 &&
        (ceilingEffects !== undefined
          ? ceilingEffects.includes(effect)
          : // Without an effect ceiling an allowlist exposes only read members during the rollout.
            allowed === undefined || effect === 'read') &&
        parentEffect(effect),
      childAllowsMember: (fullName) =>
        // An empty allowlist grants nothing, including declarative members behind the carrier pair.
        allowed?.length !== 0 &&
        !denied.has(fullName) &&
        !denied.has(fullName.split('.')[0]!) &&
        offersMember(members, fullName) &&
        pair.every(parentAllows) &&
        parent.childAllowsMember?.(fullName) !== false,
    };
  }
  const names = [...operations, ...direct.map((tool) => tool.name)];
  const required = ceiling?.requiredTools ?? [];
  const missing = required.filter((name) => (isMcp(name) ? direct.length === 0 : !names.includes(name)));
  if (
    missing.length > 0 &&
    (validateRequired || (useCode && missing.some((name) => isOperation(name) || pair.includes(name))))
  )
    throw new Error(`Native child session capability ceiling requires unavailable tools: ${missing.join(', ')}`);
  if (validateRequired && wantsMcp && !catalog)
    throw new Error('Native child session MCP tools are unavailable. Enable MCP in the parent session.');
  const borrowedNames = new Set(borrowed.map((tool) => tool.name));
  const boundBorrowed =
    borrowed.length > 0 && parent?.bindChild
      ? parent.bindChild(names, binding).filter((tool) => borrowedNames.has(tool.name) && !replaced.has(tool.name))
      : borrowed;
  if (binding && !pair.every((name) => boundBorrowed.some((tool) => tool.name === name)))
    throw new Error('Child code mode could not bind discover and exec.');
  const factories = createNativeToolFactories(nativeOptions);
  const tools = [
    ...nativeNames
      .filter((name) => !replaced.has(name))
      .map((name) => adaptNativeTool(factories[name as keyof typeof factories](request.cwd) as NativeCodingTool)),
    ...boundBorrowed.map((tool) => {
      if (!binding || !pair.includes(tool.name)) return tool;
      // Parent descriptions advertise imports, background runs and unrelated namespaces.
      const description =
        tool.name === 'exec'
          ? 'Run plain JavaScript in a bounded foreground sandbox. Use discover for available operations. No imports or background runs.'
          : 'List the operations available to this child in exec, or inspect a namespace.';
      return { ...tool, description, promptSnippet: description, promptGuidelines: [] };
    }),
    ...direct.map((tool) =>
      adaptNativeTool({
        ...tool,
        execute(toolCallId, parameters, signal, onUpdate) {
          signal?.throwIfAborted();
          if (
            resolveMcpTool?.() !== provider ||
            !catalog?.snapshot().includes(tool) ||
            parentMcpDenied() ||
            !parentAllows(tool.name)
          )
            throw new Error('The parent session MCP tool is no longer available.');
          return tool.execute(toolCallId, parameters, signal, onUpdate);
        },
      } satisfies PoChildSessionTool),
    ),
  ];
  const carrier = parent?.childRun;
  const { runId, agent, parentSessionId } = request;
  const identity = Object.freeze({ runId, agent, parentSessionId });
  return {
    tools: carrier
      ? tools.map((tool): DirectHarnessTool => ({
          ...tool,
          execute: (...args) => carrier.run(identity, () => tool.execute(...args)),
        }))
      : tools,
    activeToolNames: tools.map((tool) => tool.name),
    ...(binding
      ? {
          codeModeOperations: binding.restrictedTools,
          codeModeMembers: Object.freeze(
            allowed?.length === 0
              ? []
              : [...members].filter((name) => !denied.has(name) && !denied.has(name.split('.')[0]!)),
          ),
          codeModeEffects: Object.freeze(EFFECTS.filter((effect) => binding.childAllowsEffect!(effect))),
        }
      : {}),
    ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
  };
}

/** Refresh borrowed declarations without replacing native tools or rebinding intercom. */
export function bindChildMcpCatalog(
  runtime: DirectHarnessRuntime,
  request: PoChildSessionRequest,
  options: Pick<HeadlessChildSessionServiceOptions, 'mcpTool' | 'subscribeMcpTool' | 'parentTools'>,
  initialTools: readonly DirectHarnessTool[],
): () => void {
  if (request.capabilityCeiling !== undefined && request.capabilityCeiling.allowMcpTools !== true)
    return () => undefined;
  if (request.capabilityCeiling?.allowedTools?.every((name) => Object.hasOwn(NATIVE_TOOL_FACTORIES, name)))
    return () => undefined;
  if (request.excludeTools?.some((name) => name === 'mcp' || name === 'mcp_use')) return () => undefined;
  if (
    request.tools !== undefined &&
    !request.tools.some(
      (name) => name === 'mcp' || name === 'mcp_use' || !Object.hasOwn(NATIVE_TOOL_FACTORIES, name),
    ) &&
    !request.mcpDirectTools?.length
  )
    return () => undefined;
  const retained = initialTools.filter(
    (tool, index) =>
      Object.hasOwn(NATIVE_TOOL_FACTORIES, tool.name) ||
      (request.intercom !== undefined && index === initialTools.length - 1),
  );
  let disposed = false;
  let provider: PoChildSessionMcpTool | undefined;
  let unsubscribeCatalog: (() => void) | undefined;
  let previous: readonly PoChildSessionTool[] = [];
  let pending = Promise.resolve();
  let failure: unknown;
  const refresh = () => {
    if (disposed) return;
    // A superseded selection temporarily hides both the provider and the parent grants.
    // Leave the snapshot untouched until the selection listener retries with live grants.
    const parent = options.parentTools?.();
    if (options.parentTools && !parent) return;
    const current = options.mcpTool?.();
    const changed = current !== provider;
    if (changed) {
      unsubscribeCatalog?.();
      provider = current;
      unsubscribeCatalog = provider?.catalog?.subscribe(refresh);
    }
    const snapshot = provider?.catalog?.snapshot() ?? [];
    if (!changed && snapshot.length === previous.length && snapshot.every((tool, index) => tool === previous[index]))
      return;
    previous = snapshot;
    const composition = composeDirectHarnessRequestOptions(request, options.mcpTool, false, parent);
    const direct = (composition.tools ?? []).filter((tool) => !Object.hasOwn(NATIVE_TOOL_FACTORIES, tool.name));
    pending = pending
      .then(async () => {
        if (!disposed) await runtime.replaceTools([...retained, ...direct]);
      })
      .catch((error: unknown) => {
        failure = error;
      });
  };
  const unsubscribeProvider = options.subscribeMcpTool?.(refresh);
  refresh();
  return () => {
    disposed = true;
    unsubscribeProvider?.();
    unsubscribeCatalog?.();
    if (failure !== undefined) throw new Error('Child MCP catalog refresh failed.', { cause: failure });
  };
}

/** The request as stored for a re-attach: data only, without its live intercom, environment or source. */
export function storedRequest(request: PoChildSessionRequest): JsonObject {
  const { intercom: _intercom, environment: _environment, source: _source, ...data } = request;
  return JSON.parse(JSON.stringify(data)) as JsonObject;
}
