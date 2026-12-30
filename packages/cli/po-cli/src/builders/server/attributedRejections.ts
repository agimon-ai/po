/**
 * A late-bound sink between the process guards (installed before the server runs) and the running server, which
 * matches an attributed unhandled rejection to the package generation on probation.
 *
 * AVOID:
 * - Buffering rejections before the server binds: one that arrives that early has no probation to feed.
 */

export interface AttributedRejection {
  readonly packageName: string;
  readonly snapshotHash?: string;
}

let sink: ((attribution: AttributedRejection, reason: unknown) => void) | undefined;

/** Binds the running server's handler; returns the unbind. */
export function bindAttributedRejections(
  next: (attribution: AttributedRejection, reason: unknown) => void,
): () => void {
  sink = next;
  return () => {
    if (sink === next) sink = undefined;
  };
}

/** Hands one attributed rejection to the bound server, if any. */
export function emitAttributedRejection(attribution: AttributedRejection, reason: unknown): void {
  sink?.(attribution, reason);
}
