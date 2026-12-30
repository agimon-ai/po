import type { Context as IoContext } from '@agimon-ai/po-contract/context';

import type { JsonValue } from '../../schemas/sessionProtocol';
import type { HookMap } from '../../types/server/directHarnessRuntime';

/** A tool as a model request offers it: data only, never the callback that runs it. */
export interface ToolDeclaration {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: JsonValue;
}

export interface CatalogRevision {
  readonly revision: number;
  readonly tools: readonly ToolDeclaration[];
}

/** One issued call. The pinned `revision` names what the model saw; it is never a grant. */
export interface ToolCall {
  readonly conversationId: string;
  readonly taskId?: string;
  readonly callId: string;
  readonly name: string;
  readonly revision: number;
  readonly arguments: Record<string, JsonValue>;
  readonly signal?: AbortSignal;
}

/** What the tool returned, passed through unchanged: the wire that carries it, not the executor, serializes it. */
export interface ToolOutcome {
  readonly content: readonly unknown[];
  readonly details?: unknown;
  readonly isError?: boolean;
}

export type ToolProgress = (partial: ToolOutcome) => void;

/** What a turn renders for one request: committed sections, and a request-only tail hooks never rewrite. */
export interface PreparedContext {
  readonly sections: Readonly<Record<string, string>>;
  readonly tail: Readonly<Record<string, string>>;
  readonly onDispatch?: () => void;
  readonly contextRevision: number;
  readonly catalogRevision: number;
}

export interface ContextRequest {
  /** Host data committed alongside the rendered prompt, outside instruction hooks. */
  readonly committed?: Readonly<Record<string, string>>;
  readonly keys: readonly string[];
}

/** The live surface a catalog and executor adapt. `SessionToolSurface` and a remote parent link both fit it. */
export interface ToolSurfaceSource {
  readSurface(): {
    readonly revision: number;
    readonly tools: readonly {
      readonly name: string;
      readonly label?: string;
      readonly description: string;
      readonly parameters: unknown;
    }[];
  };
  invokeTool(invocation: {
    readonly revision: number;
    /** The issued call's ID, for a source whose tools take one. */
    readonly callId?: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly signal?: AbortSignal;
    readonly onUpdate?: (partial: { content: readonly unknown[]; details?: unknown; isError?: boolean }) => void;
  }): Promise<{ content: readonly unknown[]; details?: unknown; isError?: boolean }>;
}

/** The hooks a turn runs in order, by their Pi names. */
export type LifecycleHookName = 'transform_context' | 'before_tool' | 'after_tool' | 'before_compaction';

export type LifecycleHookHandlers = {
  readonly [K in LifecycleHookName]?: (
    event: HookMap[K]['event'],
    context: IoContext,
  ) => HookMap[K]['result'] | Promise<HookMap[K]['result']>;
};

/** Correlation for the call in flight, for logs and traces. Absent by default, and never an authority token. */
export interface ToolInvocationMeta {
  readonly conversationId: string;
  readonly callId: string;
}
