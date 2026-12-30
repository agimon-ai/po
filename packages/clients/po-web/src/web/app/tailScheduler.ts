/**
 * Runs one session's pending streamed text in the next animation frame, so a burst paints once.
 *
 * Browsers pause animation frames in a hidden tab. Text that arrives while hidden folds at once,
 * and text still waiting when the tab hides folds then.
 */
export function scheduleTail(flush: () => void): void {
  if (typeof document === 'undefined' || document.hidden) {
    flush();
    return;
  }
  const run = (): void => {
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    flush();
  };
  const onVisibilityChange = (): void => {
    if (document.hidden) run();
  };
  const frame = requestAnimationFrame(run);
  document.addEventListener('visibilitychange', onVisibilityChange);
}
