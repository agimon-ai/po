// Import-free so browser-facing schemas (hubChannel) can use these without pulling in the harness runtime types.

/**
 * Who sent one input to a child. Stamped by the host that admitted it, never
 * read back from message text, so a transcript can say who spoke.
 */
export interface PoChildSessionSender {
  readonly kind: 'human' | 'agent' | 'system';
  readonly id?: string;
  readonly name: string;
}

/** A bare string is an input whose sender was not recorded. */
export type PoChildSessionInput = string | { readonly text: string; readonly sender: PoChildSessionSender };
