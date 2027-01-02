import { loadDomainsAsync, resolveManifestPluginEntriesAsync } from '@agimon-ai/po-config/domains';
import { loadHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import { PO_CODEMODE_CONTRACT, type PoCodemodeScriptSource, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_USER_MCP_CONFIG_FILE, type PoMcpProjectionResolverService } from '@agimon-ai/po-core/mcpProjection';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, getOrThrow, removePath, withAbortSignal } from '@agimon-ai/po-core/platform';
import {
  defineRoot,
  defineService,
  PoInvocation,
  runCleanups,
  type PoServiceIdentity,
} from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_PROCESS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { DiReactiveCell } from '@agimon-ai/po-core/serverTransaction';
import { Cause, Effect, Exit, type Scope, Path } from 'effect';

import { ProjectionInputsUnavailable } from '../../../../dataTypes/domainSessionErrors';
import { PO_MCP_PROJECTION_RESOLVER_CONTRACT } from '../../../../schemas/mcpProjectionResolver';
import { mountDomainDiscovery, type DomainDiscovery } from '../../../../services/domainDiscovery';
import { publishDomainLatentOffers } from '../../../../services/latentOffers';
import { mcpAllowlistOf } from '../../../../services/mcpFilter';
import { materializePluginEntries } from '../../../../services/pluginMaterializer';
import { mountPluginNamespace } from '../../../../services/pluginNamespace';
import { describePlugin } from '../../../../services/pluginSettings';
import { marketplaceAuthority } from '../../../../services/pluginSettings/authority';
import { stageMcpResources } from '../../../../services/resourceCollector';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { domainServerResources } from './_lib/domainServerResources';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/**
 * Publishes the session's MCP projection resolver, mounts the `plugins` code-mode namespace, reports invalid domains,
 * and registers plugin code-mode script folders once code mode mounts.
 */
const buildResolver: Effect.Effect<
  PoMcpProjectionResolverService,
  never,
  | PoServiceIdentity<'po/headless-host'>
  | PoServiceIdentity<'po/server-scope'>
  | PoServiceIdentity<'po/fs'>
  | PoServiceIdentity<'po/host-process'>
  | PoServiceIdentity<'po/domain-engine'>
  | PoInvocation
  | Path.Path
  | Scope.Scope
> = Effect.gen(function* () {
  const path = yield* Path.Path;
  const invocation = yield* PoInvocation;
  const agent = yield* PoHeadlessHost;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const hostProcess = yield* PO_HOST_PROCESS_CONTRACT;
  const signal = yield* Effect.abortSignal;
  const cleanups: (() => void | Promise<void>)[] = [];
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => runCleanups(cleanups.toReversed(), 'Domain session cleanup failed.')),
  );
  const io = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const execution = agent.context;
  const home = execution.configHomeDirectory ?? execution.environment.HOME;
  if (!home) throw new Error('Domain session requires an admitted home directory.');
  // Follow code mode once. Repeated follow calls would retain each superseded script list until unmount.
  // Folder availability can change even when manifest and plugin entries are identical.
  const discoveryCell = new DiReactiveCell<DomainDiscovery & { scripts: PoCodemodeScriptSource[] }>(1, {
    domains: {},
    scripts: [],
  });
  let codemode: PoCodemodeService | undefined;
  const registrationsByKey = new Map<string, { source: PoCodemodeScriptSource; registration: { dispose(): void } }>();
  const syncScripts = () => {
    const desired = new Map<string, PoCodemodeScriptSource>();
    if (codemode) {
      for (const script of discoveryCell.read().value.scripts) {
        desired.set(`${script.domain}\0${script.directory}`, script);
      }
    }
    for (const [key, { registration }] of registrationsByKey) {
      if (desired.has(key)) continue;
      registration.dispose();
      registrationsByKey.delete(key);
    }
    if (!codemode) return;
    for (const [key, source] of desired) {
      if (!registrationsByKey.has(key)) {
        registrationsByKey.set(key, { source, registration: codemode.registerScripts('@agimon-ai/po-domain', source) });
      }
    }
  };
  cleanups.push(
    scope.follow(PO_CODEMODE_CONTRACT, (service) => {
      codemode = service;
      const detach = () => {
        if (codemode !== service) return;
        codemode = undefined;
        syncScripts();
      };
      try {
        syncScripts();
        return detach;
      } catch (error) {
        detach();
        throw error;
      }
    }),
  );
  const readOrigin = marketplaceAuthority(scope);
  const engine = yield* WorkspaceEngine;
  const read = mountDomainDiscovery(
    scope,
    execution,
    fs,
    path,
    signal,
    readOrigin,
    invocation,
    engine.names,
    engine.content,
    engine.domains,
  );
  let revision = 0;
  const publish = (discovery: DomainDiscovery, requested: number) =>
    Effect.gen(function* () {
      if (requested !== revision || signal.aborted) return;
      const next = yield* domainServerResources(
        execution,
        fs,
        io,
        discovery,
        (key, fallback, vars) =>
          scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
          formatMessage(fallback, vars),
      );
      if (requested !== revision || signal.aborted) return;
      if (discoveryCell.commit(1, { ...discovery, scripts: next.scripts })) syncScripts();
    });
  const resolver: PoMcpProjectionResolverService = {
    async resolve(domains, sessionPlugins = []) {
      // Read before acquiring the temporary directory: interruption cannot orphan a staged projection.
      const inputs = await invocation.runExit(
        Effect.gen(function* () {
          const operation = Effect.gen(function* () {
            const result = yield* Effect.exit(
              Effect.gen(function* () {
                const unavailable = (cause: unknown) => new ProjectionInputsUnavailable({ cause });
                const { state } = yield* Effect.tryPromise({
                  try: () =>
                    loadHarnessStateAsync(fs, { ...execution.environment }, io, undefined, path, {
                      pid: hostProcess.pid,
                    }),
                  catch: unavailable,
                });
                // Projection is an authority check, not discovery. Revalidate pins and disabled entries
                // even when invoked outside a selection refresh.
                const origin = yield* Effect.tryPromise({ try: readOrigin, catch: unavailable });
                const manifest = yield* Effect.tryPromise({
                  try: () =>
                    loadDomainsAsync(
                      fs,
                      execution.repoRoot,
                      io,
                      home,
                      execution.configEnvironment ?? execution.environment,
                      origin,
                      path,
                    ),
                  catch: unavailable,
                });
                return { state, manifest };
              }),
            );
            yield* Effect.annotateCurrentSpan('po.outcome', Exit.isSuccess(result) ? 'loaded' : 'unavailable');
            return result;
          });
          let result: Effect.Success<typeof operation> | undefined;
          yield* operation.pipe(
            Effect.tap((exit) =>
              Effect.sync(() => {
                result = exit;
              }),
            ),
            Effect.asVoid,
            Effect.withSpan('po_domain.projection.inputs', {}, { captureStackTrace: false }),
          );
          return yield* result!;
        }),
        { signal },
      );
      if (Exit.isFailure(inputs)) {
        signal.throwIfAborted();
        const [reason] = inputs.cause.reasons;
        const cause = reason && Cause.isFailReason(reason) ? reason.error.cause : inputs.cause;
        if (cause instanceof Error) throw cause;
        throw new Error('Domain projection inputs are unavailable.', { cause });
      }
      const { state, manifest } = inputs.value;
      const directory = getOrThrow(await fs.createTempDir('po-domain-mcp-', io));
      try {
        // Session plugins load as standalone ones would, so a disabled or unknown name stays out.
        const entries = await resolveManifestPluginEntriesAsync(
          fs,
          { ...manifest, standalone: [...(manifest.standalone ?? []), ...sessionPlugins] },
          [...domains],
          [...state.pluginDirectories],
          io,
          home,
          path,
        );
        const plugins = await materializePluginEntries(entries, {
          content: engine.content,
          fs,
          path,
          readOrigin,
          homeDirectory: home,
          environment: execution.environment,
          signal,
          invocation,
        });
        const allowlist = mcpAllowlistOf(manifest, [...domains]);
        // A domain allowlist would hide a session plugin's own servers, which the person approved by name.
        if (allowlist) {
          for (const plugin of plugins.filter((entry) => sessionPlugins.includes(entry.name ?? ''))) {
            const agentPlugin = plugin.manifest?.agentPluginSchema !== undefined;
            const { mcpServers } = await describePlugin({ fs, path }, plugin.directory, agentPlugin);
            allowlist.servers = [...(allowlist.servers ?? []), ...mcpServers];
          }
        }
        const staged = await stageMcpResources(execution.repoRoot, plugins, {
          fs,
          path,
          enabled: true,
          temporaryDirectory: directory,
          homeDirectory: home,
          mcpAllowlist: allowlist,
          userMcpConfigPath: `${poHomeDirectory(home, execution.environment, path)}/${PO_USER_MCP_CONFIG_FILE}`,
        });
        return {
          projection: staged.mcpProjection,
          cleanup: () => removePath(fs, directory, BACKGROUND_CONTEXT),
        };
      } catch (error) {
        await removePath(fs, directory, BACKGROUND_CONTEXT);
        throw error;
      }
    },
  };
  const pluginHost = {
    path,
    fs,
    readOrigin,
    homeDirectory: home,
    environment: execution.environment,
    workspaceRoot: execution.repoRoot,
  };
  cleanups.push(mountPluginNamespace({ sessionId: execution.sessionId, host: pluginHost, agent })(scope));
  cleanups.push(publishDomainLatentOffers(scope, pluginHost, () => agent.context.selection));
  yield* publish(yield* read.initial, ++revision);
  if (agent.subscribeSelection) {
    cleanups.push(
      agent.subscribeSelection(async (_, { refresh }) => {
        if (!refresh?.includes('domains')) return;
        const requested = ++revision;
        const snapshot = await read(refresh);
        const result = await invocation.runExit(publish(snapshot, requested), { signal });
        if (Exit.isFailure(result) && !signal.aborted) throw Cause.squash(result.cause);
      }),
    );
  }
  return resolver;
});

const services = [defineService(PO_MCP_PROJECTION_RESOLVER_CONTRACT, buildResolver)] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-domain/session',
  exclusive: false,
  inject: [WorkspaceEngine, PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT, PO_HOST_PROCESS_CONTRACT],
  services,
});
