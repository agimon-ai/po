import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import {
  buildContribution,
  PoInvocation,
  type PoEffectContribution,
  type PoEffectSurface,
} from '@agimon-ai/po-core/pluginAbi';
import { PO_PROMPT_ADMISSION_CONTRACT } from '@agimon-ai/po-core/promptAdmission';
import {
  PO_FS_CONTRACT,
  type PoServerScope,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import { Path, Cause, Context, Effect, Exit, Layer, Scope } from 'effect';

import { PROFILE_SOURCES_SERVICE } from '../../src/constants/profileSources';
import type { ProfileHostRoot } from '../../src/extensions/(backend)/_lib/profileHostRoot';
import hostRoot from '../../src/extensions/(backend)/root.server';
import { createProfileSessionState } from '../../src/extensions/workspaces/sessions/(backend)/_lib/profileSession';
import type { ProfileSessionRoot } from '../../src/extensions/workspaces/sessions/(backend)/_lib/profileSessionRoot';
import sessionRoot from '../../src/extensions/workspaces/sessions/(backend)/root.server';
import { createProfileActivity, PROFILE_ACTIVITY_CONTRACT } from '../../src/services/profileActivity';
import {
  createProfileEnrichmentHookRegistry,
  PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT,
} from '../../src/services/profileEnrichment';
import { createProfileLaunchGrants, PO_PROFILE_LAUNCH_GRANTS_CONTRACT } from '../../src/services/profileLaunchGrants';
import { PROFILE_RUNTIME_CONTRACT } from '../../src/services/profileRuntime';
import { createProfileSecrets, PROFILE_SECRETS_CONTRACT } from '../../src/services/profileSecrets';
import {
  createProfileSources,
  PROFILE_SOURCES_CONTRACT,
  readProfileSources,
  sessionProfileScope,
} from '../../src/services/profileSources';
import type { ProfileSources } from '../../src/services/profileSources/type';
import { createProfileProviderChecks, PROFILE_PROVIDER_CHECK_CONTRACT } from '../../src/services/workflowIdentity';
import { WorkspaceEngine, makeWorkspaceEngine } from '../../src/services/workspaceEngine';

const nameOf = (contract: string | PoServiceContract<unknown>): string =>
  typeof contract === 'string' ? contract : contract.name;

/**
 * A server scope over a plain table, resolved by contract name as the host's scope is. Tests bind and unbind
 * services by name; `follow` reattaches on every change, like the real scope.
 */
export class TestScope {
  readonly bindings = new Map<string, unknown>();
  private readonly listeners = new Set<(name: string) => void>();

  readonly service: PoServerScopeService;

  constructor(readonly level: PoServerScopeService['level'] = 'host') {
    this.service = this.createService();
  }

  provide(contract: string | PoServiceContract<unknown>, value?: unknown): void {
    const name = nameOf(contract);
    if (value === undefined) this.bindings.delete(name);
    else this.bindings.set(name, value);
    for (const listener of Array.from(this.listeners)) listener(name);
  }

  get(contract: string | PoServiceContract<unknown>): unknown {
    return this.bindings.get(nameOf(contract));
  }

  private createService(): PoServerScopeService {
    return {
      level: this.level,
      id: `test-${this.level}`,
      owner: { kind: 'host' },
      resolve: <T>(contract: PoServiceContract<T>) => this.bindings.get(contract.name) as T | undefined,
      provide: async <T>(contract: PoServiceContract<T>, value: T) => {
        this.provide(contract, value);
        return async () => {
          if (this.bindings.get(contract.name) === value) this.provide(contract);
        };
      },
      follow: <T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) => {
        let current: T | undefined;
        let detach: (() => void) | void;
        const sync = () => {
          const next = this.bindings.get(contract.name) as T | undefined;
          if (next === current) return;
          const previous = detach;
          detach = undefined;
          current = next;
          previous?.();
          if (next !== undefined) detach = attach(next);
        };
        const listener = (name: string) => {
          if (name === contract.name) sync();
        };
        this.listeners.add(listener);
        sync();
        return () => {
          this.listeners.delete(listener);
          const previous = detach;
          detach = undefined;
          current = undefined;
          previous?.();
        };
      },
      own: () => undefined,
      emit: () => undefined,
      broadcast: () => undefined,
      on: () => () => undefined,
      answer: () => () => undefined,
      ask: () => undefined,
      snapshot: () => {
        throw new Error('TestScope has no snapshot.');
      },
    } as unknown as PoServerScopeService;
  }
}

/** A host service for a level: only `scope` and `context` are read by profile routes. */
export function testHost(
  scope: PoServerHostService['scope'],
  context: Partial<PoApiContext> = {},
): PoServerHostService {
  return { scope, context: { scope, onNotice: () => undefined, ...context } } as unknown as PoServerHostService;
}

async function build<T>(
  contribution: PoEffectContribution<PoEffectSurface, T, unknown, unknown>,
  context: Context.Context<unknown>,
): Promise<T> {
  return Effect.runPromise(
    buildContribution(contribution, context as unknown as Context.Context<never>) as Effect.Effect<T>,
  );
}

export interface HostRouteOptions {
  readonly scope: TestScope;
  readonly fs: FileSystem;
  readonly host?: PoServerHostService;
  readonly signal?: AbortSignal;
}

/** Builds a host or workspace route over the host root value it reads, as the generated entry does. */
export async function buildHostLevelRoute(
  route: PoEffectContribution<'route', PoApi, unknown, unknown>,
  { scope, fs, host = testHost('host'), signal = new AbortController().signal }: HostRouteOptions,
): Promise<PoApi> {
  const sources = (scope.get(PROFILE_SOURCES_SERVICE) as ProfileSources | undefined) ?? createProfileSources();
  const path = Effect.runSync(Effect.provide(Path.Path, Path.layer));
  const value: ProfileHostRoot = {
    host,
    scope: scope.service,
    fs,
    secrets: createProfileSecrets({ readBinding: async () => undefined }),
    sources,
    enrichmentHooks: createProfileEnrichmentHookRegistry(),
    activity: createProfileActivity(),
    launchGrants: createProfileLaunchGrants({ path, fs, signal }),
    providerChecks: createProfileProviderChecks(),
    signal,
  };
  const context = Context.make(hostRoot.tag, value).pipe(
    Context.add(Path.Path, path),
    Context.add(PoInvocation, { runExit: Effect.runPromiseExit }),
    Context.add(PO_SERVER_SCOPE_CONTRACT, scope.service),
    Context.add(PO_SERVER_HOST_CONTRACT, host),
  );
  return build(route, context as unknown as Context.Context<unknown>);
}

/** Builds a session contribution over a session root value. */
export async function buildSessionContribution<T>(
  contribution: PoEffectContribution<PoEffectSurface, T, unknown, unknown>,
  value: ProfileSessionRoot,
): Promise<T> {
  const context = Context.make(sessionRoot.tag, value).pipe(
    Context.add(PO_SERVER_SCOPE_CONTRACT, value.scope),
    Context.add(PO_SERVER_HOST_CONTRACT, value.host),
    Context.add(PoInvocation, { runExit: (program, options) => Effect.runPromiseExit(program, options) }),
  );
  return build(contribution, context as unknown as Context.Context<unknown>);
}

export interface SessionRootOptions {
  readonly agent: unknown;
  readonly fs: FileSystem;
  readonly host?: PoServerHostService;
  readonly scope?: TestScope | PoServerScopeService;
  readonly runtime?: unknown;
  readonly state?: ProfileSessionRoot['state'];
  readonly signal?: AbortSignal;
}

/** A session root value over test doubles; sources are read from the scope per call, as the root does. */
export function sessionRootValue({
  agent,
  fs,
  host = testHost('session'),
  scope = new TestScope('session'),
  runtime = { readSelection: () => undefined },
  state = createProfileSessionState(),
  signal = new AbortController().signal,
}: SessionRootOptions): ProfileSessionRoot {
  const profileScope = sessionProfileScope(host.context);
  const service = scope instanceof TestScope ? scope.service : scope;
  return {
    engine: Effect.runSync(makeWorkspaceEngine),
    path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
    agent: agent as ProfileSessionRoot['agent'],
    host,
    scope: service,
    fs,
    hostHomeDirectory: host.context.homeDirectory,
    profileScope,
    state,
    runtime: runtime as ProfileSessionRoot['runtime'],
    signal,
    sources: () => readProfileSources(service, profileScope),
  };
}

export interface MountedSessionRoot {
  readonly value: ProfileSessionRoot;
  dispose(): Promise<void>;
}

/** Builds the session root as a level does: in its own scope, over the contracts it injects. */
export async function mountSessionRoot({
  agent,
  host,
  scope,
  fs,
}: {
  readonly agent: unknown;
  readonly host: PoServerHostService;
  readonly scope: TestScope;
  readonly fs: FileSystem;
}): Promise<MountedSessionRoot> {
  const context = Context.make(PoHeadlessHost, agent as PoHeadlessHostService).pipe(
    Context.add(PO_SERVER_HOST_CONTRACT, host),
    Context.add(PO_SERVER_SCOPE_CONTRACT, scope.service),
    Context.add(PoInvocation, { runExit: Effect.runPromiseExit }),
    Context.add(PO_FS_CONTRACT, fs),
    Context.add(WorkspaceEngine, Effect.runSync(makeWorkspaceEngine)),
  );
  const lifetime = await Effect.runPromise(Scope.make());
  const built = await Effect.runPromise(
    Layer.buildWithScope(Layer.provideMerge(Layer.mergeAll(...sessionRoot.services), sessionRoot.layer), lifetime).pipe(
      Effect.provide(context),
      Effect.provide(Path.layer),
    ),
  );
  const releaseRuntime = await scope.service.provide(
    PROFILE_RUNTIME_CONTRACT,
    Context.get(built, PROFILE_RUNTIME_CONTRACT),
  );
  const releaseAdmission = await scope.service.provide(
    PO_PROMPT_ADMISSION_CONTRACT,
    Context.get(built, PO_PROMPT_ADMISSION_CONTRACT),
  );
  return {
    value: Context.get(built, sessionRoot.tag),
    dispose: async () => {
      await releaseAdmission();
      await releaseRuntime();
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
    },
  };
}

/** The plugin-facing view of a real server scope, as a level hands a package its scope. */
export function scopeService(scope: PoServerScope): PoServerScopeService {
  return {
    level: scope.level,
    id: scope.label,
    owner: { kind: 'host' },
    resolve: (contract) => scope.resolve(contract),
    provide: (contract, value) => scope.bind(contract, value),
    follow: (contract, attach) => scope.follow(contract, attach),
    own: (cleanup) => scope.own(cleanup),
    emit: (event, payload) => scope.emit(event, payload),
    broadcast: (event, payload) => scope.broadcast(event, payload),
    on: (event, listener) => scope.on(event, listener),
    answer: (query, answerer) => scope.answer(query, answerer),
    ask: (query, input) => scope.ask(query, input),
    snapshot: () => scope.snapshot(),
  } as PoServerScopeService;
}

export interface MountedHostRoot {
  readonly value: ProfileHostRoot;
  dispose(): Promise<void>;
}

/** Builds the host root in its own lifetime over a real host scope, the file system and SQLite. */
export async function mountHostRoot({
  scope,
  fs,
  host,
}: {
  readonly scope: PoServerScope;
  readonly fs: FileSystem;
  readonly host: PoServerHostService;
}): Promise<MountedHostRoot> {
  const context = Context.make(PO_SERVER_HOST_CONTRACT, host).pipe(
    Context.add(PO_SERVER_SCOPE_CONTRACT, scopeService(scope)),
    Context.add(PoInvocation, { runExit: Effect.runPromiseExit }),
    Context.add(PO_FS_CONTRACT, fs),
  );
  const lifetime = await Effect.runPromise(Scope.make());
  const exit = await Effect.runPromiseExit(
    Layer.buildWithScope(Layer.provideMerge(Layer.mergeAll(...hostRoot.services), hostRoot.layer), lifetime).pipe(
      Effect.provide(context),
      Effect.provide(Path.layer),
    ),
  );
  if (Exit.isFailure(exit)) {
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    throw Cause.squash(exit.cause);
  }
  const releases =
    scope.level === 'host'
      ? [
          await scope.bind(
            PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT,
            Context.get(exit.value, PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT),
          ),
          await scope.bind(PROFILE_ACTIVITY_CONTRACT, Context.get(exit.value, PROFILE_ACTIVITY_CONTRACT)),
          await scope.bind(PROFILE_SECRETS_CONTRACT, Context.get(exit.value, PROFILE_SECRETS_CONTRACT)),
          await scope.bind(PROFILE_SOURCES_CONTRACT, Context.get(exit.value, PROFILE_SOURCES_CONTRACT)),
          await scope.bind(
            PO_PROFILE_LAUNCH_GRANTS_CONTRACT,
            Context.get(exit.value, PO_PROFILE_LAUNCH_GRANTS_CONTRACT),
          ),
          await scope.bind(PROFILE_PROVIDER_CHECK_CONTRACT, Context.get(exit.value, PROFILE_PROVIDER_CHECK_CONTRACT)),
        ]
      : [];
  return {
    value: Context.get(exit.value, hostRoot.tag),
    dispose: async () => {
      for (const release of releases.reverse()) await release();
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
    },
  };
}
