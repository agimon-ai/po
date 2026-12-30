import type { StartupStage, StartupStampClock } from './type';

export type { StartupStage, StartupStampClock } from './type';

/** Records each startup stage once per launch as `startup-stamp {"stage","at","elapsedMs"}`; repeats are ignored. */
export function createStartupStamps(
  clock: StartupStampClock,
  emit: (line: string) => void,
): (stage: StartupStage) => void {
  const stamped = new Set<StartupStage>();
  return (stage) => {
    if (stamped.has(stage)) return;
    stamped.add(stage);
    // One monotonic clock for both values, so a wall-clock change cannot reorder the stamps.
    const elapsedMs = Math.round(clock.now() * 1_000) / 1_000;
    emit(`startup-stamp ${JSON.stringify({ stage, at: Math.round(clock.timeOrigin + elapsedMs), elapsedMs })}`);
  };
}
