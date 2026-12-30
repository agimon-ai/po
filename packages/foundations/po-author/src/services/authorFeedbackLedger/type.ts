import type { AuthorLedgerAnnotation, AuthorLedgerCapture, ResolveAnnotationsInput } from '../../schemas/captureLedger';

/** Captures that still have open annotations, the shape `webmcp.pendingAnnotations()` returns. */
export interface AuthorPendingAnnotations {
  openCount: number;
  captures: (Omit<AuthorLedgerCapture, 'annotations'> & {
    open: Pick<AuthorLedgerAnnotation, 'regionId' | 'ordinal' | 'comment'>[];
  })[];
}

export interface AuthorResolveAnnotationsResult {
  captureId: string;
  resolved: number;
  /** Region ids in this capture still open after the call. */
  remaining: string[];
}

/** Per-session record of every annotation the person sent and whether the agent answered it. */
export interface AuthorFeedbackLedger {
  /** Records the captures in one person message; returns the capture ids first seen here. */
  observe(text: string): string[];
  pending(): AuthorPendingAnnotations;
  resolve(input: ResolveAnnotationsInput): AuthorResolveAnnotationsResult;
  /** Every capture with every annotation, newest last; status chips read this. */
  snapshot(): AuthorLedgerCapture[];
  openRegionIds(): string[];
  subscribe(listener: () => void): () => void;
}
