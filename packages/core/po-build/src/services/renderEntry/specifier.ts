import { Effect, Path } from 'effect';

/** Generated module specifiers always use POSIX separators, even on Windows. */
export function specifierFor(entryDir: string) {
  const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
  return (file: string): string => {
    const relative = path.relative(entryDir, file.replace(/\.[^.]+$/u, ''));
    return relative.startsWith('.') ? relative : './' + relative;
  };
}
