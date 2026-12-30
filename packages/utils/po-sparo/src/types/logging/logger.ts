/** Minimal line logger. Results go to stdout so they can be piped; diagnostics go to stderr. */
export interface Logger {
  debug?(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
