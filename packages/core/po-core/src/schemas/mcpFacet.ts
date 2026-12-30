import type { Path } from 'effect';
import type { TSchema } from 'typebox';

import type {
  PoHeadlessExecutionContext,
  PoHeadlessSelection,
  PoHeadlessSelectionChange,
  PoHeadlessTool,
  PoSkillRelation,
} from './headless';

/** Repository-scoped instructions and applied selection safe to disclose to a remote MCP client. */
export interface PoMcpContextSnapshot {
  readonly session: { readonly id: string; readonly revision: number };
  readonly repository: { readonly root: string; readonly cwd: string };
  readonly selection: {
    readonly profile: string | null;
    readonly domains: readonly string[];
    readonly preset: string;
    readonly activeLayers: readonly string[];
    readonly modes?: readonly string[];
  };
  readonly instructions: readonly { readonly path: string; readonly content: string }[];
  readonly persona: string | null;
}

/** A lazy Markdown resource available only to remote MCP clients. */
export interface PoMcpSkill {
  readonly name: string;
  readonly description: string;
  readonly relations?: readonly Omit<PoSkillRelation, 'evidence'>[];
  /** Same-package MCP tool names this skill documents. Links do not grant access. */
  readonly guides?: readonly string[];
  read(context: PoHeadlessExecutionContext): string | Promise<string>;
}

/** A package-owned, immutable UI template. Session data belongs in tool results, never in this HTML. */
export interface PoMcpUiResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType: 'text/html;profile=mcp-app';
  readonly _meta?: Record<string, unknown> & {
    ui?: {
      csp?: {
        connectDomains?: string[];
        resourceDomains?: string[];
        frameDomains?: string[];
        baseUriDomains?: string[];
      };
      domain?: string;
      prefersBorder?: boolean;
    };
  };
  /** Loads static packaged HTML without an execution context. */
  read(): string | Promise<string>;
}

/** A dedicated remote surface, deliberately separate from local agent registrations. */
export interface PoMcpSessionPlugin {
  readonly tools?: readonly PoHeadlessTool<TSchema>[];
  readonly skills?: readonly PoMcpSkill[];
  readonly uiResources?: readonly PoMcpUiResource[];
}

export interface PoMcpServiceScope {
  /** Reads a service already mounted in this session without exposing host registration APIs. */
  get<T>(name: string): T | undefined;
}

export interface PoMcpPluginContext {
  readonly path?: Path.Path;
  readonly execution: PoHeadlessExecutionContext;
  readonly services: PoMcpServiceScope;
  readonly selection: {
    read(): PoHeadlessSelection;
    change(change: PoHeadlessSelectionChange): Promise<void>;
  };
  /** Reads the allowlisted repository context from the current applied session selection. */
  loadContext(): PoMcpContextSnapshot;
  /** Aborted when this plugin surface is replaced or the session closes. */
  readonly signal: AbortSignal;
  /** Rebuilds the remote surface after a live MCP catalog changes. */
  refresh(): void;
}

export interface PoMcpPluginDefinition {
  readonly name: string;
  readonly session:
    | PoMcpSessionPlugin
    | ((context: PoMcpPluginContext) => PoMcpSessionPlugin | Promise<PoMcpSessionPlugin>);
}

/** Makes an MCP declaration's contract explicit without registering it locally. */
export function defineMcpPlugin(definition: PoMcpPluginDefinition): PoMcpPluginDefinition {
  return definition;
}

/** `tool/[name].mcp.ts`. Keeps the declaration independently typed. */
export function defineMcpTool<TParameters extends TSchema = TSchema, TContext = unknown>(
  tool: PoHeadlessTool<TParameters> | ((context: TContext) => PoHeadlessTool<TParameters>),
): PoHeadlessTool<TParameters> | ((context: TContext) => PoHeadlessTool<TParameters>) {
  return tool;
}

/** `skill/[name].mcp.ts`. Keeps remote guidance out of the local prompt surface. */
export function defineMcpSkill<TContext = unknown>(
  skill: PoMcpSkill | ((context: TContext) => PoMcpSkill),
): PoMcpSkill | ((context: TContext) => PoMcpSkill) {
  return skill;
}

/** `resource/[name].mcp.ts`. Static UI resources stay separate from session guidance. */
export function defineMcpUiResource(resource: PoMcpUiResource): PoMcpUiResource {
  return resource;
}
