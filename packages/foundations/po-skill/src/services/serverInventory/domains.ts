import { loadDomainsAsync, resolveManifestPluginEntriesAsync } from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { materializePluginEntries, type DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import { Effect, Path, Result } from 'effect';

import { SkillDiscoveryError } from '../../dataTypes/skillDiscoveryErrors';
import type { DiscoveryInput } from './type';
export function failure(cause: unknown) {
  return new SkillDiscoveryError({ message: cause instanceof Error ? cause.message : String(cause), cause });
}
export function io<A>(read: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: failure });
}

/** A skill-only host has no domain service. A failed shared generation must not fall back to a second disk read. */
export const skillDomains = Effect.fnUntraced(function* (
  execution: DiscoveryInput,
  fs: FileSystem,
  home: string,
  signal: AbortSignal,
  diagnostics: string[],
  discovery?: DomainDiscovery,
  readOrigin?: () => Promise<string | null>,
) {
  const path = yield* Path.Path;
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  let manifest = discovery?.manifest;
  if (!discovery) {
    const result = yield* Effect.result(
      Effect.gen(function* () {
        const origin = readOrigin ? yield* io(readOrigin) : null;
        return yield* io(() =>
          loadDomainsAsync(fs, execution.repoRoot, context, home, execution.environment, origin, path),
        );
      }),
    );
    if (Result.isFailure(result)) diagnostics.push('Domain skills are unavailable: ' + result.failure.message);
    else manifest = result.success;
  }
  if (discovery?.error) diagnostics.push(`Domain skills are unavailable: ${discovery.error}`);
  return {
    manifest,
    pluginsFor: Effect.fnUntraced(function* (domain?: string) {
      const resolved = domain === undefined ? undefined : discovery?.domains[domain];
      if (resolved) {
        if ('error' in resolved) return yield* failure(resolved.error);
        return [...resolved.plugins];
      }
      const current = manifest;
      if (!current) return [];
      const names = domain === undefined ? [] : [domain];
      const entries = yield* io(() => resolveManifestPluginEntriesAsync(fs, current, names, [], context, home, path));
      return yield* io(() =>
        materializePluginEntries(entries, {
          fs,
          path,
          readOrigin,
          homeDirectory: home,
          environment: execution.environment,
          signal,
        }),
      );
    }),
  };
});
