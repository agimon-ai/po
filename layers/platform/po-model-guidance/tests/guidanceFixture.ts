import { posix } from 'node:path';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, Path } from 'effect';

const testPath = Path.make({ ...Effect.runSync(Effect.provide(Path.Path, Path.layer)), ...posix });

export function mount<A>(
  build: Effect.Effect<A, never, PoInvocation | Path.Path>,
  signal?: () => AbortSignal | undefined,
) {
  return Effect.runSync(
    Effect.provideService(Effect.provideService(build, Path.Path, testPath), PoInvocation, {
      runExit: signal
        ? (program, options) => Effect.runPromiseExit(program, { signal: signal() ?? options?.signal })
        : Effect.runPromiseExit,
    }),
  );
}

export function fixture(files: Map<string, string>) {
  return {
    async readTextFile(path: string) {
      const value = files.get(path);
      return value === undefined ? { ok: false, error: { code: 'not_found' } } : { ok: true, value };
    },
  } as unknown as FileSystem;
}

export const trusted = {
  resolve(identity: string) {
    const current = { identity, revision: 'v1' };
    return { current, approved: current };
  },
};
