import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { Cause, Effect, Stream } from 'effect';

import { UiOperationError } from '../../dataTypes/UiOperationError';

export function sessionToolNames(session: PoHeadlessExecutionContext['session']) {
  return Effect.try({
    try: () => session.entriesNewestFirst({ type: 'message' }),
    catch: (cause) => new UiOperationError({ cause }),
  }).pipe(
    Effect.flatMap((entries) =>
      Stream.fromAsyncIterable(entries, (error) => new Cause.UnknownError(error)).pipe(
        Stream.runFold(
          () => new Set<string>(),
          (names, entry) => {
            for (const name of toolNames([entry])) names.add(name);
            return names;
          },
        ),
      ),
    ),
  );
}

export function toolNames(entries: readonly Record<string, unknown>[]): string[] {
  const names = new Set<string>();
  for (const entry of entries) {
    const message = entry.message;
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const name = (block as { name?: unknown }).name;
      if (typeof name === 'string' && name) names.add(name);
    }
  }
  return [...names].sort();
}
