import type { McpConfiguredServer, McpServerEntry } from '../../types/webMcp';

/** A validated request to add one server: what the settings UI sent, checked again at the hub. */
export interface McpServerAddition {
  readonly name: string;
  readonly entry: McpServerEntry;
}

/** A refusal the person can act on: 400 for what they typed, 409 for the file it would land in. */
export interface McpServerConfigRefusal {
  readonly ok: false;
  readonly status: 400 | 409;
  readonly error: string;
}

export type McpServerConfigResult<T> = { readonly ok: true; readonly value: T } | McpServerConfigRefusal;

export type { McpConfiguredServer };
