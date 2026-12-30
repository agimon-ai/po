import type { SlotDeclaration } from '@agimon-ai/po-core/web';
import type { ComponentType } from 'react';

import type { AuthorJsonSchema } from './author';
import type { AuthorPreviewPanelProps } from './authorPreview';

/** The canvas a plugin tool acts on, bound by Author so the model never names it. */
export interface AuthorCanvasTypeTarget {
  sessionId: string;
  path: string;
}

/** One browser tool a plugin canvas type adds. Author checks the name and count when it builds the profile. */
export interface AuthorCanvasTypeTool {
  name: string;
  label?: string;
  description: string;
  inputSchema: AuthorJsonSchema;
  execute(input: unknown, signal: AbortSignal, target: AuthorCanvasTypeTarget): Promise<unknown>;
}

/** Data a plugin places in `author.canvas-type`: its browser tools, and optionally its own view, for canvases whose path it matches. */
export interface AuthorCanvasTypeContribution {
  version: 1;
  /** Lowercase id `[a-z][a-z0-9-]{0,31}`; the same id the plugin registers on the server. */
  type: string;
  /** Pure and synchronous, on the path alone. A throw counts as no match. */
  match(path: string): boolean;
  tools: readonly AuthorCanvasTypeTool[];
  /** Shown by default instead of Author's built-in view for matching canvases; the toolbar still switches to Source. */
  panel?: ComponentType<AuthorPreviewPanelProps>;
  /** `false` hides Author's dock tab while a matching canvas is focused, for a panel that takes feedback on itself. */
  authorDock?: false;
}

const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,29}$/u;
const MAX_TOOLS = 15;

function isTool(input: unknown): input is AuthorCanvasTypeTool {
  if (typeof input !== 'object' || input === null) return false;
  const tool = input as Record<string, unknown>;
  return (
    typeof tool.name === 'string' &&
    TOOL_NAME_PATTERN.test(tool.name) &&
    (tool.label === undefined || typeof tool.label === 'string') &&
    typeof tool.description === 'string' &&
    typeof tool.inputSchema === 'object' &&
    tool.inputSchema !== null &&
    !Array.isArray(tool.inputSchema) &&
    typeof tool.execute === 'function'
  );
}

export function parseAuthorCanvasTypeContribution(input: unknown): AuthorCanvasTypeContribution | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.type !== 'string' || !TYPE_PATTERN.test(candidate.type)) return null;
  if (typeof candidate.match !== 'function') return null;
  const tools = candidate.tools;
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS || !tools.every(isTool)) return null;
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length) return null;
  if (candidate.panel !== undefined && typeof candidate.panel !== 'function') return null;
  if (candidate.authorDock !== undefined && candidate.authorDock !== false) return null;
  return candidate as unknown as AuthorCanvasTypeContribution;
}

export const authorCanvasTypeSlot: SlotDeclaration<AuthorCanvasTypeContribution> = {
  slot: 'author.canvas-type',
  description:
    'Add browser tools, and optionally a default view, for a canvas type a plugin registers through po/author.',
  parse: parseAuthorCanvasTypeContribution,
};
