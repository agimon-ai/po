import type { ExtensionScope } from '../../types/extensionGraph';

/** Version 1 matches core PoWebBrainMetadata; this build package has no runtime core dependency. */
export interface WebMetadata {
  version: 1;
  slots: { name: string; scope: ExtensionScope; description?: string; parent?: string; kind: 'data' | 'component' }[];
  fills: { id: string; slot: string | null; scope: ExtensionScope; placement: 'verified' | 'unverified' }[];
  diagnostics: string[];
}

export interface SyntaxNode {
  type: string;
  [key: string]: unknown;
}
