export const VOICE_LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'none'] as const;

export type VoiceLogLevel = (typeof VOICE_LOG_LEVELS)[number];

export type VoiceEmitLogLevel = Exclude<VoiceLogLevel, 'none'>;

export type VoiceLogAttributes = Readonly<Record<string, unknown>>;

export interface VoiceLogger {
  readonly minimumLevel: VoiceLogLevel;
  isEnabled(level: VoiceEmitLogLevel): boolean;
  trace(message: string, attributes?: VoiceLogAttributes): void;
  debug(message: string, attributes?: VoiceLogAttributes): void;
  info(message: string, attributes?: VoiceLogAttributes): void;
  warn(message: string, attributes?: VoiceLogAttributes): void;
  error(message: string, attributes?: VoiceLogAttributes): void;
  fatal(message: string, attributes?: VoiceLogAttributes): void;
}
