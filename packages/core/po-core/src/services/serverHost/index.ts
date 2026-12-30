/**
 * The server host a package registers through at one scope level.
 *
 * DESIGN PATTERNS:
 * - One mount table per level. Every package registers through this service, so
 *   the level has a single ordered record of what is mounted and under what.
 * - Base paths are first-come. A collision is reported and skipped, so one
 *   misdeclared package cannot take a server down.
 * - Owner-aware stacking: the next generation of the same package may register the same base path,
 *   channel or method while its previous generation still serves. The newest wins; ending either one
 *   leaves the other in place, so a reload never shows a gap.
 * - Handlers are started lazily on first mount and closed on dispose, so a
 *   package that registers and immediately unwinds leaves nothing running.
 *
 * AVOID:
 * - Letting a throwing `start` escape. A package whose API cannot start is
 *   reported and skipped; the remaining packages still mount.
 * - Reaching for node:*. The host owns the listener; this only owns the table.
 */

import type { Static, TSchema } from 'typebox';

import type { PoHubChannel, PoHubChannelHost, PoHubChannelSource } from '../../schemas/hubChannel';
import type { PoApi, PoApiContext, PoApiHandler, PoApiPublicRoutes, PoApiScope } from '../../schemas/packageApi';
import type { PoPluginCaller, PoPluginMethod, PoPluginRegistry } from '../../schemas/pluginProtocol';
import type { PoServerHostService, PoServerRegistration } from '../../schemas/serverPlugin';

interface MountedApi {
  readonly basePath: string;
  /** The package that registered it; undefined for the host's own registrations, which never stack. */
  readonly owner?: string;
  readonly handler: PoApiHandler;
  readonly publicRoutes?: PoApiPublicRoutes;
}

interface MountedChannel {
  readonly channel: PoHubChannel;
  readonly owner?: string;
  readonly source?: PoHubChannelSource;
  readonly registration?: PoServerRegistration;
}

export interface CreatePoServerHostOptions {
  scope: PoApiScope;
  context: PoApiContext;
  /** Required when packages may register live channels. */
  channelHost?: PoHubChannelHost;
  /** Delegates channel mounting to an owner of the canonical channel table; `owner` names the package. */
  mountChannel?: (channel: PoHubChannel, owner?: string) => PoServerRegistration;
  /** Shared exact-scope dispatch table, owned by the server composition. */
  pluginRegistry?: PoPluginRegistry;
  /** Called when an API mount table entry appears or disappears. */
  onChange?: (mounted: readonly string[]) => void;
}

/**
 * The owner-aware registration seam. Scope generations pass their package name so the next generation of the
 * same package stacks over the previous one; the published `PoServerHostService` signatures stay unchanged.
 */
export interface PoOwnerAwareServerHost {
  registerApi(api: PoApi, owner?: string): PoServerRegistration;
  registerChannel(channel: PoHubChannel, owner?: string): PoServerRegistration;
  registerMethod<TInput extends TSchema, TOutput extends TSchema>(
    definition: PoPluginMethod<TInput, TOutput>,
    handler: (input: Static<TInput>, caller: PoPluginCaller) => Static<TOutput> | Promise<Static<TOutput>>,
    owner?: string,
  ): PoServerRegistration;
}

/** Whether a registration by `owner` may stack over one held by `holder`. */
export function stacksOver(owner: string | undefined, holder: string | undefined): boolean {
  return owner !== undefined && owner === holder;
}

/** The mount table a server host exposes to its packages, plus the router's read side. */
export interface PoServerHost
  extends Omit<PoServerHostService, 'registerApi' | 'registerChannel' | 'registerMethod'>, PoOwnerAwareServerHost {
  /** The handler owning a base path, for the router that dispatches to it. */
  handlerFor(basePath: string): PoApiHandler | undefined;
  /** The routes a base path serves without the host token; only a host-scope host holds any. */
  publicRoutesFor(basePath: string): PoApiPublicRoutes | undefined;
  /** Close every mounted handler and empty the table. */
  dispose(): void;
}

export function createPoServerHost(options: CreatePoServerHostOptions): PoServerHost {
  const { scope, context } = options;
  const notice = (message: string): void => context.onNotice(message);
  const mounts: MountedApi[] = [];
  const channels: MountedChannel[] = [];
  const methods = new Set<() => void>();
  let disposed = false;

  const basePaths = (): string[] => [...new Set(mounts.map((mount) => mount.basePath))];
  const changed = (): void => options.onChange?.(basePaths());

  const noop: PoServerRegistration = { mounted: false, dispose: () => undefined };

  const registerApi = (api: PoApi, owner?: string): PoServerRegistration => {
    if (disposed) {
      notice(`package API '${api.basePath}' is skipped: the server host is already disposed.`);
      return noop;
    }
    const holder = mounts.findLast((mount) => mount.basePath === api.basePath);
    if (holder !== undefined && !stacksOver(owner, holder.owner)) {
      notice(`package API '${api.basePath}' is skipped: another package already claims it.`);
      return noop;
    }
    if (api.publicRoutes !== undefined && scope !== 'host') {
      notice(`package API '${api.basePath}' is skipped: public routes are accepted at host scope only.`);
      return noop;
    }
    if (api.publicRoutes?.paths.some((path) => !path.startsWith('/')) === true) {
      notice(`package API '${api.basePath}' is skipped: every public route path must start with '/'.`);
      return noop;
    }
    let handler: PoApiHandler;
    try {
      const started = api.start(context);
      // The router can also mount an uninstrumented API with prototype methods.
      handler = started.retire
        ? {
            fetch: (...args) => started.fetch(...args),
            ...(started.upgrade ? { upgrade: started.upgrade.bind(started) } : {}),
            retire: started.retire.bind(started),
            close: () => started.close(),
          }
        : started;
    } catch (error) {
      notice(`package API '${api.basePath}' did not start (${String(error)}); it is skipped.`);
      return noop;
    }
    const mount: MountedApi = {
      basePath: api.basePath,
      handler,
      publicRoutes: api.publicRoutes,
      ...(owner === undefined ? {} : { owner }),
    };
    mounts.push(mount);
    changed();
    return {
      mounted: true,
      dispose: () => {
        // Host teardown may already have closed this exact registration.
        const index = mounts.indexOf(mount);
        if (index < 0) return;
        mounts.splice(index, 1);
        try {
          handler.close();
        } catch (error) {
          notice(`package API '${mount.basePath}' did not close cleanly (${String(error)}).`);
        }
        changed();
      },
    };
  };

  const registerChannel = (channel: PoHubChannel, owner?: string): PoServerRegistration => {
    if (disposed) {
      notice(`hub channel '${channel.frameType}' is skipped: the server host is already disposed.`);
      return noop;
    }
    if (options.mountChannel !== undefined) {
      let registration: PoServerRegistration;
      try {
        registration = options.mountChannel(channel, owner);
      } catch (error) {
        notice(`hub channel '${channel.frameType}' did not mount (${String(error)}); it is skipped.`);
        return noop;
      }
      if (registration.mounted !== true) return registration;
      const mount: MountedChannel = { channel, registration, ...(owner === undefined ? {} : { owner }) };
      channels.push(mount);
      let released = false;
      return {
        mounted: true,
        dispose: () => {
          if (released) return;
          released = true;
          const index = channels.indexOf(mount);
          if (index >= 0) channels.splice(index, 1);
          try {
            registration.dispose();
          } catch (error) {
            notice(`hub channel '${channel.frameType}' did not close cleanly (${String(error)}).`);
          }
        },
      };
    }
    const channelHost = options.channelHost;
    if (!channelHost) {
      notice(`hub channel '${channel.frameType}' is skipped: this server host has no channel capability.`);
      return noop;
    }
    const channelHolder = channels.findLast((mount) => mount.channel.frameType === channel.frameType);
    if (channelHolder !== undefined && !stacksOver(owner, channelHolder.owner)) {
      notice(`hub channel '${channel.frameType}' is skipped: another package already claims it.`);
      return noop;
    }
    let source: PoHubChannelSource;
    try {
      source = channel.start(channelHost);
    } catch (error) {
      notice(`hub channel '${channel.frameType}' did not start (${String(error)}); it is skipped.`);
      return noop;
    }
    const mount: MountedChannel = { channel, source, ...(owner === undefined ? {} : { owner }) };
    channels.push(mount);
    let released = false;
    return {
      mounted: true,
      dispose: () => {
        if (released) return;
        released = true;
        const index = channels.indexOf(mount);
        if (index >= 0) channels.splice(index, 1);
        try {
          source.close();
        } catch (error) {
          notice(`hub channel '${channel.frameType}' did not close cleanly (${String(error)}).`);
        }
      },
    };
  };

  const registerMethod: PoOwnerAwareServerHost['registerMethod'] = (definition, handler, owner) => {
    if (disposed || !options.pluginRegistry) {
      notice(
        `plugin method '${definition.service}.${definition.method}' is skipped: this host has no plugin dispatcher.`,
      );
      return noop;
    }
    const mount =
      scope === 'host'
        ? { scope: 'host' as const }
        : scope === 'workspace' && context.workspaceId
          ? { scope: 'workspace' as const, workspaceId: context.workspaceId }
          : scope === 'session' && context.sessionId
            ? { scope: 'session' as const, sessionId: context.sessionId }
            : undefined;
    if (!mount) {
      notice(`plugin method '${definition.service}.${definition.method}' is skipped: this host has no mount identity.`);
      return noop;
    }
    try {
      const release = options.pluginRegistry.register(mount, definition, handler, owner);
      let released = false;
      const dispose = () => {
        if (released) return;
        released = true;
        methods.delete(dispose);
        release();
      };
      methods.add(dispose);
      return { mounted: true, dispose };
    } catch (error) {
      notice(`plugin method '${definition.service}.${definition.method}' did not mount (${String(error)}).`);
      return noop;
    }
  };

  return {
    scope,
    context,
    registerApi,
    registerChannel,
    registerMethod,
    mounted: basePaths,
    mountedChannels: () => [...new Set(channels.map((mount) => mount.channel.frameType))],
    // The newest registration of a base path serves it: a stacked generation takes over at once.
    handlerFor: (basePath) => mounts.findLast((mount) => mount.basePath === basePath)?.handler,
    publicRoutesFor: (basePath) => mounts.findLast((mount) => mount.basePath === basePath)?.publicRoutes,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const release of [...methods].reverse()) release();
      for (const mount of channels.splice(0).reverse()) {
        try {
          if (mount.registration !== undefined) mount.registration.dispose();
          else mount.source?.close();
        } catch (error) {
          notice(`hub channel '${mount.channel.frameType}' did not close cleanly (${String(error)}).`);
        }
      }
      for (const mount of mounts.splice(0).reverse()) {
        try {
          mount.handler.close();
        } catch (error) {
          notice(`package API '${mount.basePath}' did not close cleanly (${String(error)}).`);
        }
      }
      changed();
    },
  };
}
