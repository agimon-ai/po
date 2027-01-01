import {
  domainNamesOf,
  loadDomainsAsync,
  resolveManifestPluginEntriesAsync,
  type DomainManifest,
  type PluginEntry,
} from '@agimon-ai/po-config/domains';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServerQuery, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Cause, type Context, type Path, Effect, Exit, Fiber, Result } from 'effect';

import { materializePluginEntries } from '../pluginMaterializer';
import type { PluginContent } from '../pluginMaterializer/content';

/** One session generation. Selections and MCP credentials never enter discovery. */
export interface DomainDiscovery {
  readonly manifest?: DomainManifest;
  readonly error?: string;
  readonly domains: Readonly<Record<string, { readonly plugins: readonly PluginEntry[] } | { readonly error: string }>>;
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

type Invocation = Context.Service.Shape<typeof PoInvocation>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function discoveryReader(
  context: PoHeadlessExecutionContext,
  fs: FileSystem,
  path: Path.Path,
  signal: AbortSignal,
  readOrigin?: () => Promise<string | null>,
  invocation?: Invocation,
  indexNames: (manifest: DomainManifest) => readonly string[] = domainNamesOf,
  content?: PluginContent,
  workspaceSource?: Parameters<typeof loadDomainsAsync>[7],
) {
  const io = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const home = context.configHomeDirectory ?? context.environment.HOME;
  if (!home) throw new Error('Domain discovery requires an admitted home directory.');
  const environment = context.configEnvironment ?? context.environment;
  const load = (origin: string | null) =>
    loadDomainsAsync(fs, context.repoRoot, io, home, environment, origin, path, workspaceSource);
  const resolve = (manifest: DomainManifest, domain: string) =>
    resolveManifestPluginEntriesAsync(fs, manifest, [domain], [], io, home, path);
  const install = (entries: PluginEntry[]) =>
    materializePluginEntries(entries, {
      fs,
      content,
      path,
      readOrigin,
      homeDirectory: home,
      environment,
      signal,
      ...(invocation ? { invocation } : {}),
    });

  const discover: Effect.Effect<DomainDiscovery> = Effect.gen(function* () {
    const domains: Record<string, DomainDiscovery['domains'][string]> = Object.create(null);
    const origin = readOrigin ? yield* Effect.tryPromise({ try: readOrigin, catch: message }) : null;
    const manifest = yield* Effect.tryPromise({ try: () => load(origin), catch: message });
    const names = indexNames(manifest);
    const resolved = yield* Effect.forEach(
      names,
      (domain) => Effect.result(Effect.tryPromise({ try: () => resolve(manifest, domain), catch: message })),
      { concurrency: 4 },
    );
    // Domains can target the same installation. Keep writes ordered on both Node and edge.
    for (const [index, entries] of resolved.entries()) {
      const result = Result.isFailure(entries)
        ? entries
        : yield* Effect.result(Effect.tryPromise({ try: () => install(entries.success), catch: message }));
      domains[names[index]!] = Result.isFailure(result) ? { error: result.failure } : { plugins: result.success };
    }
    return freeze({ manifest, domains });
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(freeze({ domains: Object.create(null) as DomainDiscovery['domains'], error })),
    ),
  );

  async function run(): Promise<DomainDiscovery> {
    if (invocation) {
      const exit = await invocation.runExit(discover, { signal });
      signal.throwIfAborted();
      if (Exit.isSuccess(exit)) return exit.value;
      throw Cause.squash(exit.cause);
    }
    const domains: Record<string, DomainDiscovery['domains'][string]> = Object.create(null);
    // Public Promise callers outside a plugin generation have no host invocation.
    let manifest: DomainManifest;
    try {
      manifest = await load((await readOrigin?.()) ?? null);
    } catch (error) {
      signal.throwIfAborted();
      return freeze({ domains, error: message(error) });
    }
    for (const domain of indexNames(manifest)) {
      signal.throwIfAborted();
      try {
        domains[domain] = { plugins: await install(await resolve(manifest, domain)) };
      } catch (error) {
        domains[domain] = { error: message(error) };
      }
    }
    signal.throwIfAborted();
    return freeze({ manifest, domains });
  }
  return { discover, run };
}

export const DOMAIN_DISCOVERY_QUERY = defineServerQuery<readonly string[] | undefined, Promise<DomainDiscovery>>(
  'po/domain/discovery',
);

/** The first root to mount or reconcile supplies the immutable snapshot to its sibling.
 * The host serializes selections and passes the same refresh array to both listeners.
 * Each root owns its answer so uninstalling either leaves the other independent. */
export function mountDomainDiscovery(
  scope: PoServerScopeService,
  execution: PoHeadlessExecutionContext,
  fs: FileSystem,
  path: Path.Path,
  signal: AbortSignal,
  readOrigin?: () => Promise<string | null>,
  invocation?: Invocation,
  indexNames: (manifest: DomainManifest) => readonly string[] = domainNamesOf,
  content?: PluginContent,
  workspaceSource?: Parameters<typeof loadDomainsAsync>[7],
) {
  const reader = discoveryReader(
    execution,
    fs,
    path,
    signal,
    readOrigin,
    invocation,
    indexNames,
    content,
    workspaceSource,
  );
  let revision: readonly string[] | undefined;
  let current: Promise<DomainDiscovery> | undefined;
  scope.answer(DOMAIN_DISCOVERY_QUERY, (refresh) => (!refresh || revision === refresh ? current : undefined));
  const read = (refresh?: readonly string[]) => {
    const shared = scope.ask(DOMAIN_DISCOVERY_QUERY, refresh);
    revision = refresh;
    current = shared ?? reader.run();
    return current;
  };

  // PoInvocation only accepts work after the host finishes building the root layer.
  const initial = Effect.gen(function* () {
    const shared = scope.ask(DOMAIN_DISCOVERY_QUERY, undefined);
    if (shared) {
      current = shared;
      return yield* Effect.promise(() => shared);
    }
    // Publish the in-flight read before yielding to a sibling mount. Its fiber stays
    // in the initiating generation, and an older completion cannot replace a refresh.
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const fiber = yield* Effect.forkScoped(reader.discover);
    const pending = run(
      Fiber.await(fiber).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.die(Cause.squash(exit.cause)),
        ),
      ),
    );
    void pending.catch(() => undefined);
    current = pending;
    return yield* Fiber.join(fiber);
  });
  return Object.assign(read, { initial });
}
