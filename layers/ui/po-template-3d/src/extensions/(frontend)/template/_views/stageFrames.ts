// Keep simulation time across pauses and camera updates, excluding time spent covered.
export function startStageFrames(
  clock: { current: number },
  paused: boolean,
  draw: (seconds: number) => void,
  onFailure: () => void,
) {
  let frame: number | undefined;
  let last = performance.now();
  function paint() {
    try {
      draw(clock.current);
    } catch {
      onFailure();
      return;
    }
    if (!paused) frame = requestAnimationFrame(tick);
  }
  function tick(now: number) {
    if (now - last < 1000 / 30 - 0.5) {
      frame = requestAnimationFrame(tick);
      return;
    }
    clock.current += (now - last) / 1000;
    last = now;
    paint();
  }
  paint();
  return () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
