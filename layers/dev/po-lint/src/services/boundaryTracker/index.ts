/** Upstream BoundaryTracker's transition algorithm, without timers or disk queues. */
export function createBoundaryTracker() {
  let active: string | undefined;
  return {
    track(boundary: string): string | undefined {
      const previous = active;
      active = boundary;
      return previous === boundary ? undefined : previous;
    },
    reset() {
      active = undefined;
    },
  };
}
