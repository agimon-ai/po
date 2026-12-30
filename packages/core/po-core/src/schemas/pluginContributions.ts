import type { Static, TSchema } from 'typebox';

import type { PoApprovalPolicy } from './approval';
import type { PoCodemodeEffect } from './codemode';
import type { PoNotificationRequest } from './notification';

/** Capabilities available to portable commands on both agent hosts. */
export interface PoPluginExecution {
  readonly cwd: string;
  readonly signal?: AbortSignal;
  notify(request: PoNotificationRequest): void | Promise<void>;
}

export interface PoPluginToolResult {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  details?: unknown;
  isError?: boolean;
}

export interface PoPluginToolExecution extends PoPluginExecution {
  readonly toolCallId: string;
  update(result: PoPluginToolResult): void;
}

export interface PoPluginTool<TParameters extends TSchema = TSchema> {
  readonly kind: 'tool';
  readonly when?: {
    readonly state?: Readonly<Record<string, string>>;
    attribution?: { kind: 'mode' | 'domain'; name: string; label?: string };
    readonly domain?: string;
  };
  readonly name: string;
  readonly label?: string;
  readonly description: string;
  readonly parameters: TParameters;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  readonly executionMode?: 'parallel' | 'serial';
  /** What the tool may mutate outside its run, copied onto the registered tool for mode guards such as Plan. */
  readonly effect?: PoCodemodeEffect;
  /** Asks the person before each call; see PoApprovalPolicy for who can answer. */
  readonly approval?: PoApprovalPolicy;
  execute(input: Static<TParameters>, execution: PoPluginToolExecution): Promise<PoPluginToolResult>;
}

export interface PoPluginCommand {
  readonly kind: 'command';
  readonly name: string;
  readonly description: string;
  execute(args: string, execution: PoPluginExecution): void | Promise<void>;
}

/**
 * Preserve schema inference at the declaration, before heterogeneous composition.
 * Routed plugin files should prefer `defineTool` or `defineServerTool` from the extension file helpers.
 */
export function defineTool<TParameters extends TSchema>(
  tool: Omit<PoPluginTool<TParameters>, 'kind'>,
): PoPluginTool<TParameters> {
  return { ...tool, kind: 'tool' };
}

export function defineCommand(command: Omit<PoPluginCommand, 'kind'>): PoPluginCommand {
  return { ...command, kind: 'command' };
}
