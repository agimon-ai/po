import { Logger } from 'effect';

import { fromEffectLogLevel, isPoLogLevelEnabled, type PoLogLevel } from './logLevel';

export * from './syncLogger';
/** Drops Effect log records below `minimumLevel` before invoking `inner`. */
export function leveledLogger<Message = unknown, Output = void>(
  minimumLevel: PoLogLevel,
  inner: Logger.Logger<Message, Output>,
): Logger.Logger<Message, void> {
  if (minimumLevel === 'none') {
    return Logger.make<Message, void>(() => undefined);
  }
  return Logger.make<Message, void>((options) => {
    const candidate = fromEffectLogLevel(options.logLevel);
    if (candidate === 'none' || !isPoLogLevelEnabled(candidate, minimumLevel)) {
      return;
    }
    inner.log(options);
  });
}
