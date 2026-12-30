export type AuthorLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';
export type AuthorEmitLogLevel = Exclude<AuthorLogLevel, 'none'>;

export type AuthorLogEmit = (level: AuthorEmitLogLevel, message: string, details: readonly unknown[]) => void;

export interface AuthorLogger {
  readonly minimumLevel: AuthorLogLevel;
  isEnabled(level: AuthorEmitLogLevel): boolean;
  trace(message: string, ...details: unknown[]): void;
  debug(message: string, ...details: unknown[]): void;
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
  fatal(message: string, ...details: unknown[]): void;
}
