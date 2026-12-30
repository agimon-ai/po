import type { PoApiMount, PoApiScope } from '@agimon-ai/po-core/packageApi';
import { poScopedToWire } from '@agimon-ai/po-core/pluginProtocol';
import { parsePoWebBrainMetadata, type PoClientPluginInventory } from '@agimon-ai/po-core/serverPlugin';

import type { GlobalNativeBuild } from '../../bin/hostBootstrap';
import { isFixedHostPackage } from '../cli/extensionAssembler';
import { type GlobalNativeBuildRecord, mountNativeBuild } from '../native';
import { type GlobalWebBuildRecord, mountWebPluginSlots } from '../web';

export const REMOTE_COMPOSITION_ID = 'po-remote';

export type ScopeMount = { scope: 'host' } | { scope: 'workspace'; workspaceId: string };
export type PluginMountTarget = ScopeMount | { scope: 'session'; sessionId: string };

/** What a publish left on its mount, and whether that differs from what the mount served before. */
export interface PluginMountPublication<T> {
  readonly composition: T;
  readonly changed: boolean;
}

export interface PluginMountCompositions<
  TWeb extends { readonly scope: PoApiScope },
  TNative extends { readonly scope: PoApiScope },
  TChannelTypes,
  TLocales,
> {
  publish(
    mount: PluginMountTarget,
    build: GlobalWebBuildRecord,
    channelTypes: TChannelTypes,
    slots: string[],
    hostLocales?: TLocales,
  ): PluginMountPublication<TWeb> | undefined;
  publishNative(
    mount: PluginMountTarget,
    /** `pluginEntries` by plugin id, naming the mount's own copies. */
    build: GlobalNativeBuild,
    channelTypes: TChannelTypes,
    pluginIds: string[],
    hostLocales?: TLocales,
  ): PluginMountPublication<TNative> | undefined;
}

export interface PluginMountPublisherOptions<
  TWeb extends { readonly scope: PoApiScope },
  TNative extends { readonly scope: PoApiScope },
  TChannelTypes,
  TLocales,
> {
  packageRoots: (root: string, preset?: string, extraLayers?: readonly string[]) => readonly string[];
  getHostPackageRoots: () => readonly string[];
  getWebBuild: () => GlobalWebBuildRecord | undefined;
  getNativeBuild: () => GlobalNativeBuildRecord | undefined;
  getCompositions: () => PluginMountCompositions<TWeb, TNative, TChannelTypes, TLocales> | undefined;
  getChannelTypes: () => TChannelTypes;
  getHostLocales: () => TLocales | undefined;
  clientInventoryFor: (mount: PoApiMount) => PoClientPluginInventory;
  shippedPackages: ReadonlySet<string> | undefined;
  globalRoot: string;
  /** Receives one record per publish pass. It must not throw: a pass reports from its `finally`. */
  reportPublishes: (attributes: Record<string, number | string>) => void;
  /** Tells clients to swap to the mounts a pass changed, including when a later mount in the pass throws. */
  announce: (mounts: readonly ScopeMount[]) => void;
}

const VALID_PACKAGE_NAME = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu;

function compositionToWire<T extends { readonly scope: PoApiScope }>(composition: T | undefined) {
  return composition === undefined ? undefined : poScopedToWire(composition);
}

export function createPluginMountPublisher<
  TWeb extends { readonly scope: PoApiScope },
  TNative extends { readonly scope: PoApiScope },
  TChannelTypes,
  TLocales,
>(options: PluginMountPublisherOptions<TWeb, TNative, TChannelTypes, TLocales>) {
  const mountPackageRoots = (
    mount: { scope: string },
    root: string,
    preset?: string,
    extraLayers?: readonly string[],
  ) =>
    mount.scope === 'host'
      ? [...options.packageRoots(root, preset), ...options.getHostPackageRoots()]
      : options.packageRoots(root, preset, extraLayers);

  /**
   * Publishes one mount out of the current global build, naming only the plugin slots its root
   * resolves. A session mount passes its preset, so it names only that preset's slots.
   */
  const publishWebMount = (
    mount: PluginMountTarget,
    root: string,
    preset?: string,
    extraLayers?: readonly string[],
  ) => {
    const webBuild = options.getWebBuild();
    if (webBuild === undefined) return undefined;
    const slots = mountWebPluginSlots(webBuild, mountPackageRoots(mount, root, preset, extraLayers));
    const publication = options
      .getCompositions()
      ?.publish(
        mount,
        webBuild,
        options.getChannelTypes(),
        slots,
        mount.scope === 'host' ? options.getHostLocales() : undefined,
      );
    if (publication !== undefined) {
      const selected = new Set(slots);
      const inventory = options.clientInventoryFor(mount);
      inventory.packages = webBuild.plugins
        .filter((plugin) => selected.has(plugin.slot))
        .map((plugin) => {
          const name = plugin.brain?.packageName;
          const metadata = parsePoWebBrainMetadata(plugin.brain?.metadata);
          if (!metadata || typeof name !== 'string' || name.length > 128 || !VALID_PACKAGE_NAME.test(name))
            return {
              owner: {
                kind: 'unknown' as const,
                packageName: null,
                origin: 'unknown' as const,
              },
              web: null,
            };
          const origin =
            isFixedHostPackage(name) || options.shippedPackages?.has(name)
              ? ('po' as const)
              : options.shippedPackages
                ? ('personal' as const)
                : ('unknown' as const);
          return {
            owner: { kind: 'package' as const, packageName: name, origin },
            web: metadata,
          };
        });
      inventory.available = true;
    }
    return publication;
  };

  /** Publishes one mount's native composition out of the current global native build. */
  const publishNativeMount = (
    mount: PluginMountTarget,
    root: string,
    preset?: string,
    extraLayers?: readonly string[],
  ) => {
    const nativeBuild = options.getNativeBuild();
    if (nativeBuild === undefined) return undefined;
    const { build, pluginIds } = mountNativeBuild(nativeBuild, mountPackageRoots(mount, root, preset, extraLayers));
    return options
      .getCompositions()
      ?.publishNative(
        mount,
        build,
        options.getChannelTypes(),
        pluginIds,
        mount.scope === 'host' ? options.getHostLocales() : undefined,
      );
  };

  /** Set once a pass throws, until a whole refresh completes: some mounts may lag the active builds. */
  let behind = false;

  /**
   * Republishes shared mounts in order, announces those whose web or native composition changed and returns them. A
   * mount whose web half throws after its native half changed is announced too. Each pass reports how many mounts it
   * published, left as they were, or stopped on.
   */
  const publishSharedMounts = (
    trigger: 'refresh' | 'admission' | 'reload' | 'host_owners',
    mounts: readonly { root: string; mount: ScopeMount }[],
  ): ScopeMount[] => {
    const changed: ScopeMount[] = [];
    let published = 0;
    let unchanged = 0;
    let failed = 1;
    try {
      for (const { root, mount } of mounts) {
        let differs = false;
        try {
          differs = publishNativeMount(mount, root)?.changed === true;
          if (publishWebMount(mount, root)?.changed) differs = true;
        } finally {
          if (differs) changed.push(mount);
        }
        if (differs) published += 1;
        else unchanged += 1;
      }
      failed = 0;
      if (trigger === 'refresh') behind = false;
      return changed;
    } finally {
      if (failed > 0) behind = true;
      options.reportPublishes({
        trigger,
        mount_count: mounts.length,
        published_count: published,
        noop_count: unchanged,
        failed_count: failed,
      });
      if (changed.length > 0) options.announce(changed);
    }
  };

  const publishSavedNativeMount = (sessionId: string, root: string, preset?: string, extraLayers?: readonly string[]) =>
    publishNativeMount({ scope: 'session', sessionId }, root, preset, extraLayers)?.composition;

  const publishSavedWebMount = (sessionId: string, root: string, preset?: string, extraLayers?: readonly string[]) =>
    publishWebMount({ scope: 'session', sessionId }, root, preset, extraLayers)?.composition;

  const publishSessionCompositions = (
    sessionId: string,
    root: string,
    preset?: string,
    extraLayers?: readonly string[],
  ) => ({
    webComposition: publishWebMount({ scope: 'session', sessionId }, root, preset, extraLayers)?.composition,
    nativeComposition: publishNativeMount({ scope: 'session', sessionId }, root, preset, extraLayers)?.composition,
  });

  // A container session's checkout is never read on the host, so its plugins come from the host composition.
  const publishMirrorCompositions = (sessionId: string) => ({
    webComposition: publishWebMount({ scope: 'session', sessionId }, options.globalRoot)?.composition,
    nativeComposition: publishNativeMount({ scope: 'session', sessionId }, options.globalRoot)?.composition,
  });

  // One copy per plugin id, the host copy first. Both mounts share one key, so a new list replaces the old one.
  const publishRemoteCompositions = (pluginIds: readonly string[]) => {
    const webBuild = options.getWebBuild();
    const compositions = options.getCompositions();
    if (webBuild === undefined || compositions === undefined) return undefined;
    const wanted = new Set(pluginIds);
    const slots = new Map<string, string>();
    for (const plugin of [...webBuild.plugins].sort((a, b) => Number(b.isHost) - Number(a.isHost)))
      if (wanted.has(plugin.pluginId) && !slots.has(plugin.pluginId)) slots.set(plugin.pluginId, plugin.slot);
    const publish = (mount: { scope: 'workspace'; workspaceId: string } | { scope: 'session'; sessionId: string }) =>
      compositionToWire(
        compositions.publish(mount, webBuild, options.getChannelTypes(), [...slots.values()])?.composition,
      );
    return {
      workspace: publish({
        scope: 'workspace',
        workspaceId: REMOTE_COMPOSITION_ID,
      }),
      session: publish({
        scope: 'session',
        sessionId: REMOTE_COMPOSITION_ID,
      }),
    };
  };

  return {
    mountPackageRoots,
    publishWebMount,
    publishNativeMount,
    publishSharedMounts,
    isBehind: () => behind,
    publishSavedNativeMount,
    publishSavedWebMount,
    publishSessionCompositions,
    publishMirrorCompositions,
    publishRemoteCompositions,
  };
}
