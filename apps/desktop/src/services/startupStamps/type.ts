/** The launch milestones Desktop measures. The window usually shows before either child is healthy. */
export type StartupStage =
  | 'app-ready'
  | 'headless-health-ready'
  | 'presentation-health-ready'
  | 'main-window-first-shown';

export interface StartupStampClock {
  /** Epoch milliseconds when this process started. */
  timeOrigin: number;
  /** Monotonic milliseconds since `timeOrigin`. */
  now(): number;
}
