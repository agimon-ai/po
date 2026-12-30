import type { Static } from 'typebox';

import type { CanvasComment, CanvasEdgeKind, CanvasNodeRef } from '../../schemas/canvasDocument';
import type { CanvasNodeInputSchema, CanvasNodePatchSchema } from '../../schemas/canvasNamespace';
import type { PoInfiniteCanvasService } from '../canvasService/type';

export type CanvasNodeInput = Static<typeof CanvasNodeInputSchema>;
export type CanvasNodePatch = Static<typeof CanvasNodePatchSchema>;

export interface CanvasOutline {
  path: string;
  sha256: string;
  nodes: { id: string; type: string; label?: string; ref?: CanvasNodeRef }[];
  edges: { id: string; source: string; target: string; label?: string; kind: CanvasEdgeKind }[];
  sequences: string[][];
  /** Threads not yet resolved. */
  comments: CanvasComment[];
}

export interface CanvasNamespaceOptions {
  /** The session the namespace serves; a run from any other session is refused. */
  sessionId: string;
  service: PoInfiniteCanvasService;
  /** Throws once the session is gone. */
  assertAvailable: () => void;
}
