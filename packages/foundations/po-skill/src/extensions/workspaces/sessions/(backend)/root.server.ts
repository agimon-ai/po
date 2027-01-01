import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PoHeadlessHost, type PoHeadlessRegistration } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import {
  defineRoot,
  defineService,
  PoInvocation,
  runCleanups,
  type PoServiceIdentity,
} from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { mountDomainDiscovery, type DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import { Cause, Deferred, Effect, Exit, Fiber, Option, Path, type Scope } from 'effect';

import { SkillCommandFailure } from '../../../../dataTypes/sessionErrors';
import { hostMarketplaceOrigin } from '../../../../services/marketplace';
import { createMcpSkillProvider, MCP_SKILLS_CONTRACT, type McpSkillProvider } from '../../../../services/mcpSkills';
import { SKILL_INVENTORY_CONTRACT } from '../../../../services/skillInventory';
import { mountSkillNamespace } from '../../../../services/skillNamespace';
import type { DeferredSkillSnapshot } from '../../../../types/skills';
import { createSkillServer } from './_lib/skillServer';

// Keep fast local discovery in the first selection, but never hold the package mount for a slow scan.
const INITIAL_DISCOVERY_WAIT_MS = 1_000;

/**
 * Discovers the session's skills, registers their commands and prompt resources with the session agent, mounts
 * the `skills` code-mode namespace, and publishes the discovered skills for remote MCP clients. The root waits
 * for a session agent, so a session without one gets nothing from this package.
 */
const buildMcpSkills: Effect.Effect<
  McpSkillProvider,
  never,
  | PoServiceIdentity<'po/server-scope'>
  | PoServiceIdentity<'po/fs'>
  | PoServiceIdentity<'po/headless-host'>
  | Path.Path
  | PoInvocation
  | Scope.Scope
> = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const path = yield* Path.Path;
  const agent = yield* PoHeadlessHost;
  const invocation = yield* PoInvocation;
  const lifetime = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [() => lifetime.abort()];
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => runCleanups(cleanups.toReversed(), 'Skill session cleanup failed.')),
  );
  // Language and locale are optional and may rebind while the session runs, so read them per lookup.
  const t = (key: string, fallback: string) =>
    scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback) ?? fallback;
  const registrations: PoHeadlessRegistration[] = [];
  let generation: AbortController | undefined;
  let provider: McpSkillProvider | undefined;
  // A single namespace follows code mode for the whole mount. Swap its inventory at publication.
  const inventory: DeferredSkillSnapshot = { skills: [], diagnostics: [] };
  const clear = () => {
    generation?.abort();
    provider = undefined;
    inventory.skills = [];
    inventory.diagnostics = [];
    for (const registration of registrations.splice(0)) registration.dispose();
  };
  cleanups.push(clear);
  const readOrigin = () => hostMarketplaceOrigin(scope.resolve(PO_HOST_CONFIG_CONTRACT));
  const read = mountDomainDiscovery(scope, agent.context, fs, path, lifetime.signal, readOrigin, invocation);
  const joinedScan = yield* Deferred.make<void>();
  let revision = 0;
  const publish = (requested: number, discovery: DomainDiscovery, refresh = false) =>
    Effect.gen(function* () {
      if (requested !== revision || lifetime.signal.aborted) return;
      const server = yield* createSkillServer(
        agent,
        fs,
        path,
        t,
        scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT),
        discovery,
        refresh,
        lifetime.signal,
        readOrigin,
        scope.resolve(PO_WORKER_THREADS_CONTRACT),
        scope.resolve(PO_HOST_RUNTIME_CONTRACT)?.homeDirectory,
        scope.resolve(SKILL_INVENTORY_CONTRACT),
        refresh ? undefined : () => Deferred.doneUnsafe(joinedScan, Exit.void),
      );
      if (requested !== revision || lifetime.signal.aborted) return;
      clear();
      generation = new AbortController();
      for (const command of server.commands)
        registrations.push(
          agent.registerCommand({
            ...command,
            async execute(args, execution) {
              const operation = Effect.tryPromise({
                try: async () => command.execute(args, execution),
                catch: (cause) => new SkillCommandFailure({ cause }),
              });
              const exit = await invocation.runExit(
                Effect.gen(function* () {
                  let outcome: Exit.Exit<Effect.Success<typeof operation>, unknown> | undefined;
                  // The span ends with void, never the operation's value or error.
                  yield* Effect.gen(function* () {
                    outcome = yield* Effect.exit(operation);
                    yield* Effect.annotateCurrentSpan('outcome', Exit.isSuccess(outcome) ? 'success' : 'failure');
                  }).pipe(Effect.withSpan('po_skill.command', {}, { captureStackTrace: false }));
                  return yield* outcome!;
                }),
              );
              if (Exit.isFailure(exit)) {
                const error = Cause.squash(exit.cause);
                throw error instanceof SkillCommandFailure ? error.cause : error;
              }
            },
          }),
        );
      for (const resource of server.resources) registrations.push(agent.registerResource(resource));
      inventory.skills = server.inventory.skills;
      inventory.diagnostics = server.inventory.diagnostics;
      provider = createMcpSkillProvider(server.mcpGroups, fs, generation.signal);
    });
  const initialRevision = ++revision;
  const initial = yield* Effect.forkScoped(
    Effect.flatMap(read.initial, (discovery) => publish(initialRevision, discovery)),
  );
  // Joining an in-flight workspace scan should not charge each sibling another mount wait.
  const outcome = yield* Effect.race(
    Fiber.await(initial).pipe(Effect.timeoutOption(INITIAL_DISCOVERY_WAIT_MS)),
    Deferred.await(joinedScan).pipe(Effect.as(Option.none<Exit.Exit<void, unknown>>())),
  );
  let releaseInitial: (() => void) | undefined;
  if (Option.isSome(outcome)) yield* Effect.orDie(outcome.value);
  else {
    // A timed-out mount or a sibling joining a shared scan can activate before its own resources publish.
    releaseInitial = agent.deferPromptResources?.();
    initial.addObserver((exit) => {
      releaseInitial?.();
      if (
        Exit.isFailure(exit) &&
        !Cause.hasInterruptsOnly(exit.cause) &&
        !lifetime.signal.aborted &&
        revision === initialRevision
      ) {
        clear();
        scope.resolve(PO_SERVER_HOST_CONTRACT)?.context.onNotice('Skill discovery failed. Refresh domains to retry.');
      }
    });
  }
  cleanups.push(mountSkillNamespace(agent, inventory, fs)(scope));
  if (agent.subscribeSelection) {
    cleanups.push(
      agent.subscribeSelection(async (_, { refresh }) => {
        if (!refresh?.includes('domains')) return;
        const requested = ++revision;
        // The selection queue now owns publication, superseding the initial scan.
        releaseInitial?.();
        try {
          const snapshot = await read(refresh);
          const exit = await invocation.runExit(publish(requested, snapshot, true), { signal: lifetime.signal });
          if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        } catch (error) {
          if (requested === revision) clear();
          throw error;
        }
      }),
    );
  }
  return { list: (remote) => provider?.list(remote) ?? [] };
});

const services = [defineService(MCP_SKILLS_CONTRACT, buildMcpSkills)] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-skill/session',
  exclusive: false,
  inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT],
  optionalHostCapabilities: [PO_WORKER_THREADS_CONTRACT, PO_HOST_RUNTIME_CONTRACT],
  services,
});
