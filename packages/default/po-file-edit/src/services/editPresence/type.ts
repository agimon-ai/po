export type {
  PoEditPresenceAgent as PresenceAgent,
  PoEditPresenceEntry as PresenceEntry,
} from '@agimon-ai/po-core/packageApi';

export type PresenceContent = { readonly type: string };

/** One finished tool call, in the shape both the server plugin and child hooks see. */
export interface PresenceToolCall<TContent extends PresenceContent> {
  readonly toolName: string;
  readonly args: unknown;
  readonly content: readonly TContent[];
  readonly isError: boolean;
  readonly cwd: string;
}

export type PresenceNote = { type: 'text'; text: string };
