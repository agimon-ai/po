import { diffPluginFingerprints } from '@agimon-ai/po-contract/webCompositions';
import * as WebContracts from '@agimon-ai/po-core/web';
import { type WebPluginDefinition, type WebPluginRuntime, type WebPluginMount } from '@agimon-ai/po-core/web';
import * as WebComponents from '@agimon-ai/po-web-components';
import * as Dashboard from '@agimon-ai/po-web-dashboard';
import {
  bindWebPluginCompositions,
  recordBrowserPerformance,
  webPluginCompositionStore,
  webPluginMountState,
  type WebPluginMountState,
  type WebTemplateDecision,
} from '@agimon-ai/po-web-dashboard';
import {
  activateWebPluginSession,
  installSessionWebPlugins,
  activateWebPluginWorkspace,
  installHostWebPlugins,
  installWorkspaceWebPlugins,
  reconcileStoredLocale,
  reconcileStoredTheme,
  removeWorkspaceWebPlugins,
  removeHostWebPlugins,
  splitHostId,
  removeSessionWebPlugins,
  replaceWebPluginSlot,
  setWebPluginLoadDiagnostics,
  startPluginDefinitions,
  webPluginDiagnostics,
  type InstallDiagnostic,
} from '@agimon-ai/po-web-dashboard';
import { pluginsAtScope } from '@agimon-ai/po-web-dashboard';
import { sealedHttpSession } from '@agimon-ai/po-web-dashboard';
import * as DashboardViews from '@agimon-ai/po-web-dashboard/views';
import * as WebSecurityBrowser from '@agimon-ai/po-web-security/browser';
import * as CodeMirrorState from '@codemirror/state';
import * as CodeMirrorView from '@codemirror/view';
import * as TanstackRouter from '@tanstack/react-router';
import * as TanstackReactStore from '@tanstack/react-store';
import * as TanstackStore from '@tanstack/store';
import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import * as React from 'react';
import * as ReactDom from 'react-dom';
import * as ReactDomClient from 'react-dom/client';
import * as ReactJsxDevRuntime from 'react/jsx-dev-runtime';
import * as ReactJsxRuntime from 'react/jsx-runtime';

import { activateVerifiedBundle, activateVerifiedPluginComposition } from '../../pwa/workerClient';
import type { SessionWebComposition } from '../../types/hub';
import { defaultWebLogger, type WebLogger } from '../../types/logger';
import { importSlotEntry } from './importSlotEntry';
import { verifiedDevComposition } from './verifiedDevComposition';

/** The C7 package identity advertised by a host, not authority to load its code. */
export interface HostPluginPackage {
  name: string;
  contractFingerprint: string;
}

/** Admit local code only. Remote advertisements never become script or module URLs. */
export function admitHostPlugins<Bundle extends HostPluginPackage>(
  hostEntry: { hostId: string; url: string; packages: readonly HostPluginPackage[] },
  localBundles: readonly Bundle[],
): ({ kind: 'admitted'; package: Bundle } | { kind: 'open-on-host'; hostId: string; url: string })[] {
  return hostEntry.packages.map((advertised) => {
    const local = localBundles.find((bundle) => bundle.name === advertised.name);
    if (local && local.contractFingerprint.length > 0 && local.contractFingerprint === advertised.contractFingerprint)
      return { kind: 'admitted', package: local };
    return { kind: 'open-on-host', hostId: hostEntry.hostId, url: hostEntry.url };
  });
}

export const WebPluginPackagesContext = React.createContext<Parameters<typeof admittedHomeHosts>[1]>([]);

/** Join only server-selected verified inventories with code already in this shell. */
export function admittedHomeHosts(
  hosts: readonly {
    hostKey: string;
    /** Canonical host id, present only when the server's verified inventory names this host. */
    hostId?: string;
    label: string;
    origin: string;
    packages?: readonly { packageName: string; pluginId: string; fingerprint: string }[];
  }[],
  localBundles: readonly { packageName: string; pluginId: string; fingerprint: string }[],
) {
  return [
    { id: 'local', name: 'This host', admittedPluginIds: localBundles.map((bundle) => bundle.pluginId) },
    ...hosts.map((host) => {
      const packages = (host.packages ?? []).filter((entry) =>
        localBundles.some((bundle) => bundle.packageName === entry.packageName && bundle.pluginId === entry.pluginId),
      );
      const decisions = admitHostPlugins(
        {
          hostId: host.hostKey,
          url: host.origin,
          packages: packages.map((entry) => ({ name: entry.packageName, contractFingerprint: entry.fingerprint })),
        },
        localBundles.map((entry) => ({ ...entry, name: entry.packageName, contractFingerprint: entry.fingerprint })),
      );
      return {
        id: host.hostId ?? host.hostKey,
        name: host.label,
        openOnHostUrl: host.origin,
        admittedPluginIds: decisions.flatMap((decision) =>
          decision.kind === 'admitted' ? [decision.package.pluginId] : [],
        ),
      };
    }),
  ];
}

type Connectivity = 'connected' | 'reconnecting' | 'offline';
type InventoryHosts = Parameters<typeof admittedHomeHosts>[0];
export const hostDirectory = new TanstackStore.Store<{
  status: 'loading' | 'available' | 'error';
  hosts: InventoryHosts;
  refresh?: () => void;
  connectivity: ReadonlyMap<string, Connectivity>;
}>({ status: 'loading', hosts: [], connectivity: new Map() });

export function bindInventoryRefresh(refresh: () => void) {
  hostDirectory.setState((state) => ({ ...state, refresh }));
  return () => {
    if (hostDirectory.state.refresh !== refresh) return;
    inventorySequence++;
    hostDirectory.setState(() => ({ status: 'loading', hosts: [], connectivity: new Map() }));
  };
}

export function publishHostConnectivity(id: string, connectivity: Connectivity) {
  hostDirectory.setState((state) => {
    const next = new Map(state.connectivity);
    if (connectivity === 'offline') next.delete(id);
    else next.set(id, connectivity);
    return { ...state, connectivity: next };
  });
}

export function retryHostInventory(logger: WebLogger = defaultWebLogger) {
  const publish = beginHostInventoryRequest();
  void sealedHttpSession
    .fetch('/api/hosts', { cache: 'no-store' })
    .then(async (response) => {
      const body = response.ok ? ((await response.json()) as { hosts?: InventoryHosts } | null) : null;
      publish(Array.isArray(body?.hosts) ? body.hosts : undefined);
    })
    .catch((error: unknown) => {
      publish();
      logger.warn('Host inventories unavailable.', error);
    });
}

// Restore, explicit Retry and initial bootstrap can overlap. Only the newest request may
// replace the admitted directory or authorize removal of an existing pairing.
let inventorySequence = 0;
export function beginHostInventoryRequest() {
  const sequence = ++inventorySequence;
  return (hosts?: InventoryHosts) => {
    if (sequence !== inventorySequence) return false;
    const valid = hosts?.every(
      (host) =>
        host &&
        typeof host.hostKey === 'string' &&
        typeof host.label === 'string' &&
        typeof host.origin === 'string' &&
        (host.hostId === undefined || typeof host.hostId === 'string') &&
        (host.packages === undefined ||
          (Array.isArray(host.packages) &&
            host.packages.every((entry) => entry && typeof entry.pluginId === 'string'))),
    );
    if (valid && hosts) reconcileInventory(hosts);
    hostDirectory.setState((state) =>
      valid && hosts ? { ...state, status: 'available', hosts } : { ...state, status: 'error' },
    );
    return valid === true;
  };
}

export const WEB_PLUGIN_RUNTIME_GLOBAL = 'PoWebPluginRuntime';

/** Host-owned module singletons consumed by independently built plugin compositions. */
export interface WebPluginRuntimeModules {
  react: typeof React;
  reactJsxRuntime: typeof ReactJsxRuntime;
  reactJsxDevRuntime: typeof ReactJsxDevRuntime;
  reactDom: typeof ReactDom;
  reactDomClient: typeof ReactDomClient;
  tanstackStore: typeof TanstackStore;
  tanstackReactStore: typeof TanstackReactStore;
  webContracts: typeof WebContracts;
  webComponents: typeof WebComponents;
  dashboard: typeof Dashboard;
  dashboardViews: typeof DashboardViews;
  tanstackRouter: typeof TanstackRouter;
  webSecurityBrowser: typeof WebSecurityBrowser;
  codemirrorState: typeof CodeMirrorState;
  codemirrorView: typeof CodeMirrorView;
}

const modules: WebPluginRuntimeModules = Object.freeze({
  react: React,
  reactJsxRuntime: ReactJsxRuntime,
  reactJsxDevRuntime: ReactJsxDevRuntime,
  reactDom: ReactDom,
  reactDomClient: ReactDomClient,
  tanstackStore: TanstackStore,
  tanstackReactStore: TanstackReactStore,
  webContracts: WebContracts,
  webComponents: WebComponents,
  dashboard: Dashboard,
  dashboardViews: DashboardViews,
  tanstackRouter: TanstackRouter,
  webSecurityBrowser: WebSecurityBrowser,
  codemirrorState: CodeMirrorState,
  codemirrorView: CodeMirrorView,
});

Object.defineProperty(globalThis, WEB_PLUGIN_RUNTIME_GLOBAL, {
  configurable: false,
  enumerable: false,
  writable: false,
  value: modules,
});

bindWebPluginCompositions({
  refresh: refreshWebPluginCompositions,
  retry: retryWebPluginCompositions,
  focusWorkspace: focusWorkspaceWebPlugins,
  reloadTemplate: reloadWebTemplateDecision,
});

export { webPluginCompositionStore, webPluginMountState } from '@agimon-ai/po-web-dashboard';
export type { WebPluginCompositionState, WebPluginMountState } from '@agimon-ai/po-web-dashboard';

/** One mounted slot: the definition it installed, its running plugin, and its hold on verified assets. */
interface LoadedSlot {
  fingerprint: string | undefined;
  definition?: WebPluginDefinition;
  failures: InstallDiagnostic[];
  stop: () => void;
  release: () => void;
}

interface LoadedComposition {
  sidebarOnly: boolean;
  key: string;
  stop: () => void;
  styles: HTMLLinkElement[];
  /** Releases the styles' hold on verified assets; every slot holds its own. */
  releaseAssets: () => void;
  /** Present for a loaded composition, so a later one can replace single slots. */
  slots?: Map<string, LoadedSlot>;
  composition?: SessionWebComposition;
}
export interface CompositionsResponse {
  host?: SessionWebComposition;
  shell?: { publicKey: string; revision: number };
  /** `null` names a workspace with no host-side plugins (a sandboxed one); undefined is one not synchronized yet. */
  workspaces: { id: string; webComposition?: SessionWebComposition | null }[];
  template?: WebTemplateDecision;
  /** Set for the owner while the host holds a newer build than the one it serves. */
  stagedUpdate?: boolean;
}

/** This hub's own signed copies of another host's plugins, for that host's workspaces and sessions. */
export interface RemoteWebCompositions {
  workspace: SessionWebComposition;
  session: SessionWebComposition;
}

/**
 * Where compositions come from. The default is the sealed hub, whose plugin bytes the service worker verifies
 * against the pinned shell key. A self-hosted Worker serves a static composition from the origin that served the
 * shell, so its bytes carry the shell's own trust and load directly (`sameOrigin`).
 */
export interface WebCompositionSource {
  read: () => Promise<CompositionsResponse>;
  sameOrigin: boolean;
}

const hubCompositions: WebCompositionSource = { read: readCompositions, sameOrigin: false };

const loadedMounts = new Map<string, LoadedComposition>();
let visibleStyleMount: WebPluginMount = { scope: 'host' };
let visibleAppMount: WebPluginMount = { scope: 'host' };
const mountEpochs = new Map<string, number>();
let nextMountEpoch = 0;
const inFlightMountCounts = new Map<string, number>();
const styleControllers = new Map<string, AbortController>();
/** The mount each owner is staging, with the composition it stages. */
const pendingMounts = new Map<string, { key: string; done: Promise<void> }>();
let hasAuthoritativeInventory = false;
export const STYLE_LOAD_TIMEOUT_MS = 10_000;
let runtime: WebPluginRuntime | undefined;
let runtimeEpoch = 0;
let focusEpoch = 0;
let localVerifier: { key: string; ready: Promise<void> } | undefined;
let compositionSource = hubCompositions;
/** One read of the host's compositions and the mounts it starts. */
interface CompositionRefresh {
  /** Set once the host is mounted and every withdrawal applied, so only workspaces remain. */
  background: boolean;
  /** Mounts one listed workspace ahead of its turn; settles after the host for a workspace the host does not list. */
  mountWorkspace: (workspaceId: string) => Promise<void>;
  done: Promise<void>;
}
let compositionRefresh: CompositionRefresh | undefined;
/** The workspace the page last focused, which a refresh mounts before the others. */
let focusedWorkspaceId: string | null = null;
/** Another host's workspaces, mounted from the hub's remote composition; a refresh keeps them. */
const remoteWorkspaces = new Set<string>();
/** One remote composition request per plugin list, dropped when the hub's compositions refresh. */
let remoteCompositions: { key: string; promise: Promise<RemoteWebCompositions> } | undefined;
let focusedSessionComposition:
  | {
      sessionId: string;
      sidebarOnly: boolean;
      composition?: SessionWebComposition | null;
      workspaceId?: string;
      workspaceComposition?: SessionWebComposition;
    }
  | undefined;
/** The last session focus, reused while its session, composition, workspace and mount are unchanged. */
let lastSessionFocus:
  | {
      sessionId: string;
      sidebarOnly: boolean;
      key: string | null | undefined;
      workspaceId: string | undefined;
      runtimeEpoch: number;
      ownerEpoch: number;
      promise: Promise<void>;
    }
  | undefined;

async function bootstrapLocalVerifier(shell: CompositionsResponse['shell']): Promise<void> {
  if (typeof location === 'undefined' || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;
  // In-memory test hosts can supply plugin definitions without a signed shell.
  if (shell === undefined) return;
  const key = `${shell.publicKey}:${String(shell.revision)}`;
  if (localVerifier?.key !== key) {
    const ready = (async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      const result = await activateVerifiedBundle({ publicKey: shell.publicKey, minimumRevision: shell.revision });
      if (!result.ok) throw new Error(`The local cockpit bundle was refused (${result.code}): ${result.message}`);
      if (navigator.serviceWorker.controller) return;
      const controlled = await Effect.runPromise(
        Effect.callback<boolean>((resume) => {
          const cleanup = () => {
            clearTimeout(timeout);
            navigator.serviceWorker.removeEventListener('controllerchange', changed);
          };
          const changed = () => {
            if (!navigator.serviceWorker.controller) return;
            cleanup();
            resume(Effect.succeed(true));
          };
          const timeout = setTimeout(() => {
            navigator.serviceWorker.removeEventListener('controllerchange', changed);
            resume(Effect.succeed(false));
          }, 10_000);
          navigator.serviceWorker.addEventListener('controllerchange', changed);
          changed();
          return Effect.sync(cleanup);
        }),
      );
      if (!controlled) throw new Error('The local verification worker did not take control.');
    })();
    localVerifier = { key, ready };
    void ready.catch(() => {
      if (localVerifier?.ready === ready) localVerifier = undefined;
    });
  }
  await localVerifier.ready;
}

let checkedWorker: ServiceWorkerContainer | undefined;
const RELOAD_ENTRY = 'po:verified-shell-reload';
const SHELL_FETCH_TIMEOUT_MS = 10_000;

/** A controlled navigation can return yesterday's index while the worker revalidates it. */
export async function needsVerifiedShellReload(): Promise<boolean> {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return false;
  if (checkedWorker && checkedWorker === navigator.serviceWorker) return false;
  // Offline, the controlling worker already served the verified shell. Revalidate on the next online check.
  if (navigator.onLine === false && navigator.serviceWorker?.controller) return false;
  const { shell } = await readCompositionMetadata({
    ...hubCompositions,
    read: () => readCompositions(AbortSignal.timeout(SHELL_FETCH_TIMEOUT_MS)),
  });
  if (!shell) return false;
  await bootstrapLocalVerifier(shell);

  // Only read the index after control: the worker verifies its bytes against the pinned manifest.
  const response = await FetchHttpClient.Fetch.defaultValue()('/index.html', {
    cache: 'no-store',
    signal: AbortSignal.timeout(SHELL_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('The verified cockpit index is unavailable.');
  const verified = new DOMParser().parseFromString(await response.text(), 'text/html');
  const selector = 'script[type="module"][src]';
  const entry = verified.querySelector(selector)?.getAttribute('src');
  if (!entry) throw new Error('The verified cockpit index has no module entry.');
  const mismatch = entry !== document.querySelector(selector)?.getAttribute('src');
  if (mismatch) {
    if (sessionStorage.getItem(RELOAD_ENTRY) === entry) throw new Error('The verified cockpit entry did not update.');
    sessionStorage.setItem(RELOAD_ENTRY, entry);
  } else sessionStorage.removeItem(RELOAD_ENTRY);
  checkedWorker = navigator.serviceWorker;
  return mismatch;
}

/** `Node.DOCUMENT_POSITION_FOLLOWING`, named here so the module loads where `Node` is absent. */
const DOCUMENT_POSITION_FOLLOWING = 4;

function mountKey(mount: WebPluginMount): string {
  return mount.scope === 'host'
    ? 'host'
    : mount.scope === 'workspace'
      ? `workspace:${mount.workspaceId}`
      : `session:${mount.sessionId}`;
}

/**
 * Keep runtimes mounted, but apply CSS only for the visible application and its session.
 * The server may pick the app from another workspace than the route, so both stay visible.
 */
export function focusWebPluginStyles(mount: WebPluginMount, appMount: WebPluginMount = mount): void {
  visibleStyleMount = mount;
  visibleAppMount = appMount;
  // The app's workspace owns the layout, so it is appended last and wins over contribution utilities.
  const owners = new Set([
    'host',
    ...(mount.scope === 'session' ? [mountKey(mount)] : []),
    ...(mount.scope !== 'host' ? [`workspace:${mount.workspaceId}`] : []),
    ...(appMount.scope !== 'host' ? [`workspace:${appMount.workspaceId}`] : []),
  ]);
  for (const [owner, loaded] of loadedMounts)
    for (const style of loaded.styles) {
      style.dataset.poPluginMount = owner;
      const media = owners.has(owner) ? 'all' : 'not all';
      if (style.media !== media) style.media = media;
    }
  // Moving a <link> drops its sheet until the browser applies it again, which paints an unstyled frame on
  // every session switch. So a style moves only when it sits before the one it must follow.
  let previous: HTMLLinkElement | undefined;
  for (const owner of owners)
    for (const style of loadedMounts.get(owner)?.styles ?? []) {
      if (!style.isConnected) {
        if (previous) previous.after(style);
        else document.head.append(style);
      } else if (previous && !(previous.compareDocumentPosition(style) & DOCUMENT_POSITION_FOLLOWING))
        previous.after(style);
      previous = style;
    }
}

/**
 * Verified asset handles, counted per composition generation. Each mounted slot and each mount's
 * styles hold one, so a slot kept across a refresh still loads its lazy chunks from the
 * generation it came from; the handle closes only when its last holder unmounts.
 */
const assetHandles = new Map<
  string,
  { count: number; ready: Promise<{ url: (assetPath: string) => string; close: () => void }> }
>();

interface AssetHandle {
  url: (assetPath: string) => string;
  /** Takes one more hold on the same handle and returns its release. */
  retain: () => () => void;
  release: () => void;
}

/** Verified-asset handles currently open, for tests. */
export function openVerifiedAssetHandles(): ReadonlyMap<string, number> {
  return new Map([...assetHandles].map(([key, handle]) => [key, handle.count]));
}

async function acquireAssets(
  composition: SessionWebComposition,
  logger: WebLogger = defaultWebLogger,
): Promise<AssetHandle> {
  const key = `${composition.id}:${String(composition.revision)}`;
  let handle = assetHandles.get(key);
  if (handle === undefined) {
    const ready = (async () => {
      const devKey: unknown = import.meta.env.VITE_PO_PLUGIN_PUBLIC_KEY;
      if (
        import.meta.env.DEV &&
        typeof devKey === 'string' &&
        devKey &&
        ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
      ) {
        const assets = await verifiedDevComposition(composition, devKey);
        return { url: assets.url, close: assets.close };
      }
      if (!compositionSource.sameOrigin) {
        const verified = await activateVerifiedPluginComposition(composition);
        if (!verified.ok) throw new Error(`The plugin composition was refused (${verified.code}): ${verified.message}`);
      }
      return { url: (assetPath: string) => `${composition.verifiedAssetBaseUrl}${assetPath}`, close: () => {} };
    })();
    handle = { count: 0, ready };
    assetHandles.set(key, handle);
  }
  const held = handle;
  let closeAssets: (() => void) | undefined;
  const retain = () => {
    held.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held.count -= 1;
      if (held.count > 0) return;
      if (assetHandles.get(key) === held) assetHandles.delete(key);
      // Failed acquisition is rethrown below and has no assets to release.
      if (closeAssets) {
        void Promise.resolve()
          .then(closeAssets)
          .catch(() => {
            logger.warn('Verified plugin assets did not close cleanly.');
          });
      }
    };
  };
  // The acquisition's own hold, released through the same path as every retained one.
  const release = retain();
  try {
    const assets = await held.ready;
    closeAssets = () => assets.close();
    return { url: assets.url, retain, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** Mounts share one global build, so a mount's identity also names its plugins and their styles. */
function compositionKey(composition: SessionWebComposition): string {
  return `${composition.id}:${String(composition.revision)}:${JSON.stringify([composition.plugins, composition.pluginEntries])}:${composition.stylePaths.join(',')}:${JSON.stringify(composition.localeCatalogs)}`;
}

/**
 * Imports the given slot entries, in order, for their webPlugin export. A slot that fails to
 * load becomes a diagnostic and the remaining slots still mount.
 */
async function loadSlotPlugins(
  entries: readonly (readonly [string, string])[],
  assetUrl: (assetPath: string) => string,
): Promise<{ slot: string; definition?: WebPluginDefinition; failure?: InstallDiagnostic }[]> {
  const loaded = await Promise.allSettled(
    entries.map(async ([, entry]) => {
      const { webPlugin } = await importSlotEntry(assetUrl(entry));
      if (typeof webPlugin !== 'object' || webPlugin === null)
        throw new Error(`The slot entry '${entry}' exported no webPlugin.`);
      if ('global' in webPlugin) throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
      return webPlugin as WebPluginDefinition;
    }),
  );
  return loaded.map((result, index) => {
    const slot = entries[index]![0];
    return result.status === 'fulfilled'
      ? { slot, definition: result.value }
      : {
          slot,
          failure: {
            pluginId: slot,
            kind: 'slot-load-failed',
            message: `could not load: ${compositionError(result.reason)}`,
          },
        };
  });
}

/** Stops one slot's plugin and releases its asset hold; a failing stop is reported. */
function stopSlot(slot: LoadedSlot, logger: WebLogger = defaultWebLogger): void {
  try {
    slot.stop();
  } catch (error) {
    logger.error('Po web plugins did not stop cleanly.', error);
  } finally {
    slot.release();
  }
}

/** Stops a loaded mount and releases its styles and assets; a failing stop is reported and never blocks the rest. */
function releaseLoaded(loaded: LoadedComposition | undefined, logger: WebLogger = defaultWebLogger): void {
  if (!loaded) return;
  try {
    loaded.stop();
  } catch (error) {
    logger.error('Po web plugins did not stop cleanly.', error);
  } finally {
    for (const style of loaded.styles) style.remove();
    loaded.releaseAssets();
  }
}

function bumpMountEpoch(key: string): number {
  nextMountEpoch += 1;
  mountEpochs.set(key, nextMountEpoch);
  return nextMountEpoch;
}

function beginInFlightMount(key: string): void {
  inFlightMountCounts.set(key, (inFlightMountCounts.get(key) ?? 0) + 1);
}

function endInFlightMount(key: string): void {
  const count = (inFlightMountCounts.get(key) ?? 0) - 1;
  if (count > 0) {
    inFlightMountCounts.set(key, count);
    return;
  }
  inFlightMountCounts.delete(key);
  if (!loadedMounts.has(key) && !pendingMounts.has(key)) mountEpochs.delete(key);
}

function cancelPendingStyles(key: string): void {
  const controller = styleControllers.get(key);
  if (controller !== undefined) {
    styleControllers.delete(key);
    controller.abort();
  }
}

function disposeMount(key: string): void {
  nextMountEpoch += 1;
  if ((inFlightMountCounts.get(key) ?? 0) > 0 || pendingMounts.has(key)) {
    mountEpochs.set(key, nextMountEpoch);
  } else {
    mountEpochs.delete(key);
  }
  cancelPendingStyles(key);
  const loaded = loadedMounts.get(key);
  loadedMounts.delete(key);
  releaseLoaded(loaded);
}

async function prepareStyles(
  composition: SessionWebComposition,
  assetUrl = (assetPath: string) => `${composition.verifiedAssetBaseUrl}${assetPath}`,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HTMLLinkElement[]> {
  const { signal, timeoutMs = STYLE_LOAD_TIMEOUT_MS } = options;
  if (signal?.aborted) {
    throw new Error(`The verified plugin styles for '${composition.id}' were cancelled.`);
  }
  const links = composition.stylePaths.map((stylePath) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.media = 'not all';
    link.href = assetUrl(stylePath);
    link.dataset.poPluginComposition = composition.id;
    document.head.append(link);
    return link;
  });
  type StyleLoadError = { readonly _tag: 'StyleLoadError'; readonly message: string };
  const loadAll = Effect.forEach(
    links,
    (link) =>
      Effect.callback<void, StyleLoadError>((resume) => {
        const cleanup = () => {
          link.removeEventListener?.('load', onLoad);
          link.removeEventListener?.('error', onError);
          signal?.removeEventListener('abort', onAbort);
        };
        const onLoad = () => {
          cleanup();
          resume(Effect.void);
        };
        const onError = () => {
          cleanup();
          resume(
            Effect.fail({
              _tag: 'StyleLoadError' as const,
              message: `The verified plugin style '${link.href}' failed to load.`,
            }),
          );
        };
        const onAbort = () => {
          cleanup();
          resume(
            Effect.fail({
              _tag: 'StyleLoadError' as const,
              message: `The verified plugin style '${link.href}' was cancelled.`,
            }),
          );
        };
        link.addEventListener('load', onLoad, { once: true });
        link.addEventListener('error', onError, { once: true });
        signal?.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(cleanup);
      }),
    { concurrency: 'unbounded' },
  );
  const withAbort =
    signal === undefined
      ? loadAll
      : Effect.raceFirst(
          loadAll,
          Effect.callback<never, StyleLoadError>((resume) => {
            const onSignalAbort = () =>
              resume(
                Effect.fail({
                  _tag: 'StyleLoadError' as const,
                  message: `The verified plugin styles for '${composition.id}' were cancelled.`,
                }),
              );
            if (signal.aborted) {
              onSignalAbort();
              return;
            }
            signal.addEventListener('abort', onSignalAbort, { once: true });
            return Effect.sync(() => {
              signal.removeEventListener('abort', onSignalAbort);
            });
          }),
        );
  const guarded =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? withAbort.pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.fail({
                _tag: 'StyleLoadError' as const,
                message: `Timed out loading verified plugin styles for '${composition.id}'.`,
              }),
          }),
        )
      : withAbort;
  const loaded = await Effect.runPromise(Effect.result(guarded));
  if (loaded._tag === 'Failure') {
    for (const link of links) link.remove();
    throw new Error(loaded.failure.message);
  }
  return links;
}

function reportDiagnostics(logger: WebLogger = defaultWebLogger): void {
  for (const diagnostic of webPluginDiagnostics()) {
    logger.warn(`web plugin '${diagnostic.pluginId}' ${diagnostic.kind}: ${diagnostic.message}`);
  }
}

// An inventory error is not revocation. Only an authoritative snapshot can narrow a pairing.
const remoteAdmission = new Map<string, ReadonlySet<string> | null>();

function reconcileInventory(hosts: InventoryHosts): void {
  hasAuthoritativeInventory = true;
  const next = new Map(hosts.flatMap((host) => (host.hostId ? [[host.hostId, host] as const] : [])));
  for (const id of new Set([...remoteAdmission.keys(), ...next.keys()])) {
    const host = next.get(id);
    const allowed = host ? new Set(host.packages?.map((entry) => entry.pluginId)) : null;
    const previous = remoteAdmission.get(id);
    if (allowed) remoteAdmission.set(id, allowed);
    else remoteAdmission.delete(id);
    if (allowed && previous && [...previous].every((plugin) => allowed.has(plugin))) continue;
    if (!allowed && previous === undefined) continue;
    // Fence in-flight verification as well as loaded mounts. A retry must use current admission.
    for (const key of Object.keys(webPluginCompositionStore.state.mounts)) {
      const local = key.slice(key.indexOf(':') + 1);
      if (splitHostId(local)?.hostId !== id) continue;
      if (key.startsWith('session:')) removeSessionWebPluginRuntime(local);
      if (key.startsWith('workspace:')) {
        remoteWorkspaces.delete(local);
        disposeMount(key);
        removeWorkspaceWebPlugins(local);
        deleteMountState(key);
      }
    }
    if (!allowed) removeHostWebPlugins(id);
  }
}

function admittedComposition(mount: WebPluginMount, composition: SessionWebComposition): SessionWebComposition {
  const key =
    mount.scope === 'host' ? undefined : splitHostId(mount.scope === 'session' ? mount.sessionId : mount.workspaceId);
  const remote = key && remoteAdmission.get(key.hostId);
  if (remote === null || (key && hasAuthoritativeInventory && remote === undefined)) {
    throw new Error('This host is no longer admitted.');
  }
  const admitted = composition.plugins && new Set(composition.plugins);
  if (!remote && !admitted) return composition;
  const pluginEntries = composition.pluginEntries.filter(
    ([slot]) => (!admitted || admitted.has(slot)) && (!remote || remote.has(slot)),
  );
  return { ...composition, pluginEntries };
}

/** What one refresh or session focus asked of its mounts, for the baseline telemetry it reports. */
interface MountCounts {
  /** Slot entries imported, whether or not their mount finished. */
  loaded: number;
  /** Running slots carried into a changed composition. */
  reused: number;
  /** Slots of a mount whose composition did not change. */
  noop: number;
  /** Registry installs, removals and slot replacements, each of which rebuilds a registry. */
  rebuilds: number;
}

/** `superseded` names a focus or refresh that a later one, or a removal, replaced before it finished. */
type MountOutcome = 'ready' | 'error' | 'superseded';

function reportMounts(trigger: 'refresh' | 'session', outcome: MountOutcome, started: number, counts: MountCounts) {
  recordBrowserPerformance({
    name: 'web.browser.plugin_mounts',
    duration_ms: performance.now() - started,
    attributes: {
      trigger,
      outcome,
      slots_loaded: counts.loaded,
      slots_reused: counts.reused,
      slots_noop: counts.noop,
      registry_rebuilds: counts.rebuilds,
    },
  });
}

/** Narrow before waiting for assets. Failed replacements may only retain still-admitted slots. */
function narrowMount(mount: WebPluginMount, composition: SessionWebComposition, counts: MountCounts): void {
  const previous = loadedMounts.get(mountKey(mount));
  if (!previous?.slots || !previous.composition) return;
  const allowed = new Set(composition.pluginEntries.map(([id]) => id));
  for (const [id, slot] of [...previous.slots].reverse()) {
    if (allowed.has(id)) continue;
    previous.slots.delete(id);
    previous.key = 'narrowed';
    previous.composition = {
      ...previous.composition,
      pluginEntries: previous.composition.pluginEntries.filter(([key]) => key !== id),
    };
    stopSlot(slot);
    if (!slot.definition) continue;
    counts.rebuilds += 1;
    replaceWebPluginSlot(mount, slot.definition.id, undefined);
  }
}

/**
 * A sandboxed workspace's plugins run in its sandbox, so the host has none for it. Any it still has stop at once;
 * a workspace already withdrawn is left alone.
 */
function withdrawSandboxedWorkspace(workspaceId: string, counts: MountCounts): void {
  const owner = `workspace:${workspaceId}`;
  if (loadedMounts.get(owner)?.key === 'sandboxed') {
    // It may be loading host plugins an earlier refresh still listed.
    if (pendingMounts.has(owner)) bumpMountEpoch(owner);
    return;
  }
  disposeMount(owner);
  counts.rebuilds += 1;
  installWorkspaceWebPlugins(workspaceId, []);
  setWebPluginLoadDiagnostics({ scope: 'workspace', workspaceId }, []);
  loadedMounts.set(owner, {
    key: 'sandboxed',
    sidebarOnly: false,
    stop: () => {},
    styles: [],
    releaseAssets: () => {},
  });
}

/** Saved sessions contribute sidebar surfaces, not live actions or subscriptions. */
function sidebarContributions(plugin: WebPluginDefinition): WebPluginDefinition {
  const { id, packageName, activityGroups, activitySections, contextSections, dockFaces, slots, fills } = plugin;
  return { id, packageName, activityGroups, activitySections, contextSections, dockFaces, slots, fills };
}

/** Replace only the requested mount after its new assets have been verified. */
async function mountComposition(
  mount: WebPluginMount,
  composition: SessionWebComposition | null | undefined,
  counts: MountCounts,
  sidebarOnly = false,
): Promise<void> {
  if (!runtime) return;
  const owner = mountKey(mount);
  if (composition === null && mount.scope === 'session') {
    // A stopped session has history, not a live plugin runtime. Keep its verified inherited UI.
    counts.rebuilds += 1;
    installSessionWebPlugins(mount.sessionId, [], mount.workspaceId);
    setWebPluginLoadDiagnostics(mount, []);
    loadedMounts.set(owner, { key: 'stopped', sidebarOnly, stop: () => {}, styles: [], releaseAssets: () => {} });
    setMountState(owner, { phase: 'ready' });
    return;
  }
  if (composition === null && mount.scope === 'workspace') {
    // Its sessions still mount.
    withdrawSandboxedWorkspace(mount.workspaceId, counts);
    setMountState(owner, { phase: 'ready' });
    return;
  }
  const epoch = runtimeEpoch;
  const ownerEpoch = mountEpochs.get(owner) ?? bumpMountEpoch(owner);
  const stale = () => epoch !== runtimeEpoch || ownerEpoch !== mountEpochs.get(owner);
  // An unchanged mount stays ready: a loading flash here re-renders every subscriber for nothing.
  if (!composition || loadedMounts.get(owner)?.key !== compositionKey(composition))
    setMountState(owner, { phase: 'loading' });
  if (!composition) {
    const error = `No synchronized web composition exists for ${owner}.`;
    setMountState(owner, { phase: 'error', error });
    throw new Error(error);
  }
  composition = admittedComposition(mount, composition);
  narrowMount(mount, composition, counts);
  const key = compositionKey(composition);
  const replace = async () => {
    if (stale()) return;
    if (loadedMounts.get(owner)?.key === key) {
      const existing = loadedMounts.get(owner);
      if (existing !== undefined) {
        counts.noop += existing.slots?.size ?? 0;
        loadedMounts.delete(owner);
        loadedMounts.set(owner, existing);
      }
      setMountState(owner, { phase: 'ready' });
      return;
    }
    const previous = loadedMounts.get(owner);
    const order = composition.pluginEntries.map(([slot]) => slot);
    const diff =
      previous?.slots === undefined || previous.composition === undefined
        ? undefined
        : JSON.stringify(previous.composition.localeCatalogs) !== JSON.stringify(composition.localeCatalogs)
          ? undefined
          : diffPluginFingerprints(
              previous.composition.pluginFingerprints,
              previous.composition.pluginEntries.map(([slot]) => slot),
              composition.pluginFingerprints,
              order,
            );
    const toLoad = diff === undefined ? order : [...diff.changed, ...diff.added];
    const keepStyles =
      diff !== undefined && previous?.composition?.stylePaths.join(',') === composition.stylePaths.join(',');
    let handle: AssetHandle | undefined;
    let styles: HTMLLinkElement[] = [];
    let releaseStyles = () => {};
    let loaded: Awaited<ReturnType<typeof loadSlotPlugins>> = [];
    const abandon = () => {
      for (const style of styles) style.remove();
      releaseStyles();
      handle?.release();
    };
    try {
      if (toLoad.length > 0 || !keepStyles) {
        handle = await acquireAssets(composition);
        if (stale()) return abandon();
      }
      const entries = new Map(composition.pluginEntries);
      if (handle !== undefined && toLoad.length > 0) {
        counts.loaded += toLoad.length;
        loaded = await loadSlotPlugins(
          toLoad.map((slot): [string, string] => [slot, entries.get(slot)!]),
          handle.url,
        );
        if (stale()) return abandon();
      }
      if (!keepStyles && handle !== undefined) {
        releaseStyles = handle.retain();
        cancelPendingStyles(owner);
        const styleController = new AbortController();
        styleControllers.set(owner, styleController);
        try {
          styles = await prepareStyles(composition, handle.url, { signal: styleController.signal });
        } catch (error) {
          if (styleController.signal.aborted) return abandon();
          throw error;
        } finally {
          if (styleControllers.get(owner) === styleController) styleControllers.delete(owner);
        }
      }
      if (stale() || !runtime) return abandon();
    } catch (error) {
      abandon();
      throw error;
    }
    const activeRuntime = runtime;
    const fingerprintOf = (slot: string) => composition.pluginFingerprints?.[slot];
    const loadedBySlot = new Map(loaded.map((result) => [result.slot, result]));
    const slots = new Map<string, LoadedSlot>();
    const generation: { subscribe: Array<() => void>; publish: Array<() => void> } = { subscribe: [], publish: [] };
    const rollback = () => {
      for (const [slot, entry] of [...slots].reverse()) if (!diff?.unchanged.includes(slot)) stopSlot(entry);
      abandon();
    };
    try {
      for (const slot of order) {
        if (diff?.unchanged.includes(slot)) {
          slots.set(slot, previous!.slots!.get(slot)!);
          continue;
        }
        const result = loadedBySlot.get(slot)!;
        const entry: LoadedSlot = {
          fingerprint: fingerprintOf(slot),
          failures: result.failure === undefined ? [] : [result.failure],
          stop: () => {},
          release: handle!.retain(),
          ...(result.definition === undefined ? {} : { definition: result.definition }),
        };
        slots.set(slot, entry);
        if (entry.definition && !sidebarOnly)
          entry.stop = startPluginDefinitions(
            pluginsAtScope([entry.definition], mount.scope),
            { ...activeRuntime, mount },
            undefined,
            generation,
          );
      }
      for (const subscribe of generation.subscribe) subscribe();
    } catch (error) {
      rollback();
      throw error;
    }
    if (stale()) return rollback();
    for (const publish of generation.publish) publish();
    generation.subscribe.length = generation.publish.length = 0;
    const definitions = [...slots.values()].flatMap((entry) => (entry.definition ? [entry.definition] : []));
    counts.reused += diff?.unchanged.length ?? 0;
    counts.rebuilds += 1;
    if (mount.scope === 'host') {
      if (composition.localeCatalogs === undefined) installHostWebPlugins(definitions);
      else installHostWebPlugins(definitions, composition.localeCatalogs);
    } else if (mount.scope === 'workspace') installWorkspaceWebPlugins(mount.workspaceId, definitions);
    else {
      const plugins = pluginsAtScope(definitions, mount.scope);
      installSessionWebPlugins(
        mount.sessionId,
        sidebarOnly ? plugins.map(sidebarContributions) : plugins,
        mount.workspaceId,
      );
    }
    setWebPluginLoadDiagnostics(
      mount,
      [...slots.values()].flatMap((entry) => entry.failures),
    );
    if (previous) {
      for (const [slot, entry] of [...(previous.slots ?? [])].reverse()) if (slots.get(slot) !== entry) stopSlot(entry);
      if (keepStyles) {
        styles = previous.styles;
        releaseStyles = previous.releaseAssets;
      } else {
        for (const style of previous.styles) style.remove();
        previous.releaseAssets();
      }
    }
    if (mount.scope === 'host') {
      // Only a loaded host composition can say a remembered plugin theme or language is gone.
      reconcileStoredTheme();
      reconcileStoredLocale();
    }
    const stop = () => {
      for (const slot of [...order].reverse()) {
        const entry = slots.get(slot);
        if (entry !== undefined) stopSlot(entry);
      }
    };
    loadedMounts.set(owner, { key, sidebarOnly, stop, styles, releaseAssets: releaseStyles, slots, composition });
    handle?.release();
    focusWebPluginStyles(visibleStyleMount, visibleAppMount);
    setMountState(owner, { phase: 'ready' });
    reportDiagnostics();
  };
  cancelPendingStyles(owner);
  const pending = (pendingMounts.get(owner)?.done ?? Promise.resolve()).then(replace, replace);
  pendingMounts.set(owner, { key, done: pending });
  beginInFlightMount(owner);
  try {
    await pending;
  } catch (error) {
    if (!stale()) setMountState(owner, { phase: 'error', error: compositionError(error) });
    throw error;
  } finally {
    if (pendingMounts.get(owner)?.done === pending) pendingMounts.delete(owner);
    endInFlightMount(owner);
  }
}

function compositionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setCompositionState(state: WebPluginMountState): void {
  webPluginCompositionStore.setState((current) => ({ ...current, ...state }));
}

function setMountState(key: string, state: WebPluginMountState): void {
  webPluginCompositionStore.setState((current) => {
    const previous = current.mounts[key];
    if (previous?.phase === state.phase && previous.error === state.error) return current;
    return { ...current, mounts: { ...current.mounts, [key]: state } };
  });
}

function deleteMountState(key: string): void {
  webPluginCompositionStore.setState((current) => {
    if (!(key in current.mounts)) return current;
    const { [key]: _removed, ...mounts } = current.mounts;
    return { ...current, mounts };
  });
}

async function readCompositions(signal?: AbortSignal): Promise<CompositionsResponse> {
  const response = await sealedHttpSession.fetch('/api/compositions', { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`Could not load web compositions (${response.status}).`);
  const metadata = (await response.json()) as CompositionsResponse;
  if (
    !metadata ||
    !Array.isArray(metadata.workspaces) ||
    !metadata.workspaces.every((workspace) => workspace && typeof workspace.id === 'string')
  )
    throw new Error('Invalid web compositions response.');
  return metadata;
}

/**
 * The hub's own signed copies of the given plugins, for another host's workspaces and sessions. Plugins the hub has
 * no copy of are left out, so the remote host's code never runs here. Shared until the next composition refresh.
 */
export function readRemoteWebCompositions(pluginIds: readonly string[]): Promise<RemoteWebCompositions> {
  const key = [...new Set(pluginIds)].sort().join(',');
  if (remoteCompositions?.key === key) return remoteCompositions.promise;
  const promise = (async () => {
    const response = await sealedHttpSession.fetch(`/api/compositions/remote?plugins=${encodeURIComponent(key)}`, {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Could not load plugins for this session (${response.status}).`);
    const body = (await response.json()) as Partial<RemoteWebCompositions> | null;
    if (!body?.workspace || !body.session) throw new Error('Invalid remote web compositions response.');
    return { workspace: body.workspace, session: body.session };
  })();
  remoteCompositions = { key, promise };
  void promise.catch(() => {
    if (remoteCompositions?.promise === promise) remoteCompositions = undefined;
  });
  return promise;
}

async function readCompositionMetadata(source: WebCompositionSource) {
  const metadata = await source.read();
  if ('global' in metadata) throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  return { ...metadata, template: readTemplateDecision(metadata.template) };
}

function readTemplateDecision(value: unknown): WebTemplateDecision {
  if (value === undefined) return { mount: { scope: 'host' } };
  if (typeof value !== 'object' || value === null) throw new Error('Invalid web template decision.');
  const { id, backdrop, mount } = value as Record<string, unknown>;
  if (id !== undefined && (typeof id !== 'string' || id.length === 0)) throw new Error('Invalid web template id.');
  if (backdrop !== undefined && (typeof backdrop !== 'string' || backdrop.length === 0))
    throw new Error('Invalid web backdrop choice.');
  const choice = { id, ...(backdrop === undefined ? {} : { backdrop }) };
  if (typeof mount !== 'object' || mount === null) throw new Error('Invalid web template mount.');
  if ('scope' in mount && mount.scope === 'global')
    throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  if ('scope' in mount && mount.scope === 'host') return { ...choice, mount: { scope: 'host' } };
  if (
    'scope' in mount &&
    mount.scope === 'workspace' &&
    'workspaceId' in mount &&
    typeof mount.workspaceId === 'string' &&
    mount.workspaceId.length > 0
  )
    return { ...choice, mount: { scope: 'workspace', workspaceId: mount.workspaceId } };
  throw new Error('Invalid web template mount.');
}

/** Only explicit Settings actions re-read the server's launch-context choice. */
export async function reloadWebTemplateDecision(): Promise<void> {
  const epoch = runtimeEpoch;
  try {
    const metadata = await readCompositionMetadata(compositionSource);
    if (epoch !== runtimeEpoch) return;
    webPluginCompositionStore.setState((current) => ({
      ...current,
      template: metadata.template,
      templateError: undefined,
    }));
  } catch (error) {
    if (epoch === runtimeEpoch)
      webPluginCompositionStore.setState((current) => ({ ...current, templateError: compositionError(error) }));
  }
}

/**
 * Mounts the host, then the focused workspace, then the rest. A request joins the running refresh until only
 * background workspaces remain; after that it starts over, so a stalled workspace never hides a later withdrawal.
 */
export function refreshWebPluginCompositions(): Promise<void> {
  if (compositionRefresh !== undefined && !compositionRefresh.background) return compositionRefresh.done;
  setCompositionState({ phase: 'loading', error: undefined });
  // Every workspace and session inherits host readiness. A reconnect alone changes no verified mount.
  if (webPluginCompositionStore.state.mounts.host?.phase !== 'ready') setMountState('host', { phase: 'loading' });
  let hostMounted = false;
  const epoch = runtimeEpoch;
  const started = performance.now();
  const counts: MountCounts = { loaded: 0, reused: 0, noop: 0, rebuilds: 0 };
  /** Also true once the runtime stopped, which drops the current refresh. */
  const superseded = () => compositionRefresh !== refresh;
  const foreground = (async (): Promise<CompositionsResponse['workspaces']> => {
    const metadata = await readCompositionMetadata(compositionSource);
    if (superseded()) return [];
    // A new build changes the signed revision, so remote sessions ask again on their next focus.
    remoteCompositions = undefined;
    webPluginCompositionStore.setState((current) => ({
      ...current,
      template: current.template ?? metadata.template,
      stagedUpdate: metadata.stagedUpdate === true,
    }));
    const admitted = new Set(
      [...metadata.workspaces.map((workspace) => workspace.id), ...remoteWorkspaces].map((id) => `workspace:${id}`),
    );
    for (const key of Object.keys(webPluginCompositionStore.state.mounts))
      if (key.startsWith('workspace:') && !admitted.has(key)) {
        disposeMount(key);
        counts.rebuilds += 1;
        removeWorkspaceWebPlugins(key.slice('workspace:'.length));
        webPluginCompositionStore.setState((current) => {
          const mounts = { ...current.mounts };
          delete mounts[key];
          return { ...current, mounts };
        });
      }
    if (!metadata.host || loadedMounts.get('host')?.key !== compositionKey(metadata.host))
      setMountState('host', { phase: 'loading' });
    if (metadata.host) narrowMount({ scope: 'host' }, admittedComposition({ scope: 'host' }, metadata.host), counts);
    for (const workspace of metadata.workspaces) {
      const mount = { scope: 'workspace' as const, workspaceId: workspace.id };
      if (workspace.webComposition) {
        const next = admittedComposition(mount, workspace.webComposition);
        const staged = pendingMounts.get(mountKey(mount));
        // An earlier refresh may still be loading this workspace. It must not install plugins withdrawn since.
        if (staged !== undefined && staged.key !== compositionKey(next)) bumpMountEpoch(mountKey(mount));
        narrowMount(mount, next, counts);
      } else if (workspace.webComposition === null) withdrawSandboxedWorkspace(workspace.id, counts);
    }
    await bootstrapLocalVerifier(metadata.shell);
    if (superseded()) return [];
    await mountComposition({ scope: 'host' }, metadata.host, counts);
    hostMounted = true;
    return metadata.workspaces;
  })();
  const workspaceMounts = new Map<string, Promise<void>>();
  const mountWorkspace = (workspaceId: string): Promise<void> => {
    let mounted = workspaceMounts.get(workspaceId);
    if (mounted === undefined) {
      mounted = foreground.then(async (workspaces) => {
        const workspace = workspaces.find((entry) => entry.id === workspaceId);
        if (workspace === undefined || superseded()) return;
        await mountComposition({ scope: 'workspace', workspaceId }, workspace.webComposition, counts);
      });
      workspaceMounts.set(workspaceId, mounted);
    }
    return mounted;
  };
  const settle = async (): Promise<void> => {
    try {
      const workspaces = await foreground;
      refresh.background = true;
      // The page draws the focused workspace's plugins inside the template's app, so those two come first.
      const template = webPluginCompositionStore.state.template?.mount;
      const first = [focusedWorkspaceId, template?.scope === 'workspace' ? template.workspaceId : null];
      const errors: string[] = [];
      for (const id of new Set([...first, ...workspaces.map((workspace) => workspace.id)])) {
        if (superseded()) break;
        if (id === null) continue;
        try {
          await mountWorkspace(id);
        } catch (error) {
          // Each mount owns its error. Finish independent workspaces before reporting the refresh failure.
          errors.push(compositionError(error));
        }
      }
      if (superseded()) {
        if (epoch !== runtimeEpoch) return;
        if (runtime) reportMounts('refresh', 'superseded', started, counts);
        // Whoever awaited this refresh wants current mounts, which the newer one owns.
        return compositionRefresh?.done;
      }
      if (errors.length > 0) throw new Error(errors.join('; '));
      setCompositionState({ phase: 'ready', error: undefined });
      if (runtime) reportMounts('refresh', 'ready', started, counts);
    } catch (error) {
      if (!superseded()) {
        const failure: WebPluginMountState = { phase: 'error', error: compositionError(error) };
        // Metadata and shell verification can fail before mountComposition gets to settle this state.
        if (!hostMounted) setMountState('host', failure);
        setCompositionState(failure);
        if (runtime) reportMounts('refresh', 'error', started, counts);
      }
      throw error;
    } finally {
      if (!superseded()) compositionRefresh = undefined;
    }
  };
  const refresh: CompositionRefresh = { background: false, mountWorkspace, done: settle() };
  compositionRefresh = refresh;
  return refresh.done;
}

/** Waits for one workspace's own mount in the running refresh; another workspace's failure or stall never blocks it. */
async function workspaceMounted(workspaceId: string): Promise<void> {
  let refresh = compositionRefresh;
  while (refresh !== undefined) {
    const current = refresh;
    try {
      await current.mountWorkspace(workspaceId);
    } catch (error) {
      if (webPluginMountState({ scope: 'workspace', workspaceId }).phase !== 'ready') throw error;
    }
    // A newer refresh may have replaced this one while the workspace loaded.
    refresh = compositionRefresh === current ? undefined : compositionRefresh;
  }
}

/** Retries composition delivery and restores the last requested session mount. */
export async function retryWebPluginCompositions(): Promise<void> {
  const refreshed = refreshWebPluginCompositions();
  const workspaceId = focusedSessionComposition?.workspaceId;
  if (workspaceId === undefined) await refreshed;
  else {
    // The composition store reports the other workspaces' failures.
    void refreshed.catch(() => undefined);
    await workspaceMounted(workspaceId);
  }
  const focused = focusedSessionComposition;
  if (focused === undefined || runtime === undefined) return;
  await focusSessionWebPlugins(
    focused.sessionId,
    focused.composition,
    focused.workspaceId,
    focused.workspaceComposition,
    focused.sidebarOnly,
  );
}

export async function focusWorkspaceWebPlugins(workspaceId: string | null): Promise<void> {
  activateWebPluginWorkspace(workspaceId);
  focusedWorkspaceId = workspaceId;
  if (!workspaceId) return;
  // The composition store reports the other workspaces' failures.
  if (compositionRefresh === undefined && !loadedMounts.has(`workspace:${workspaceId}`))
    void refreshWebPluginCompositions().catch(() => undefined);
  await workspaceMounted(workspaceId);
  const readiness = webPluginMountState({ scope: 'workspace', workspaceId });
  if (readiness.phase === 'error') throw new Error(readiness.error);
}

/**
 * Session focus changes visibility; it does not destroy other mounts. A null composition explicitly names a
 * stopped session, while undefined means a missing live composition. Unchanged focus reuses the prior request.
 * Another host's session passes its `workspaceComposition`, since the hub lists no such workspace.
 */
export function focusSessionWebPlugins(
  sessionId: string | null,
  composition: SessionWebComposition | null | undefined,
  workspaceId?: string,
  workspaceComposition?: SessionWebComposition,
  sidebarOnly = false,
): Promise<void> {
  const key = composition == null ? composition : compositionKey(composition);
  const last = lastSessionFocus;
  if (
    sessionId !== null &&
    last?.sessionId === sessionId &&
    last.key === key &&
    last.sidebarOnly === sidebarOnly &&
    last.workspaceId === workspaceId &&
    last.runtimeEpoch === runtimeEpoch &&
    last.ownerEpoch === (mountEpochs.get(`session:${sessionId}`) ?? 0)
  ) {
    activateWebPluginSession(sessionId);
    return last.promise;
  }
  const promise = focusSessionMount(sessionId, composition, workspaceId, workspaceComposition, sidebarOnly);
  lastSessionFocus =
    sessionId === null
      ? undefined
      : {
          sessionId,
          sidebarOnly,
          key,
          workspaceId,
          runtimeEpoch,
          ownerEpoch: mountEpochs.get(`session:${sessionId}`) ?? 0,
          promise,
        };
  void promise.catch(() => {
    // A failed focus must run again on the next request so retry and reconnect can remount.
    if (lastSessionFocus?.promise === promise) lastSessionFocus = undefined;
  });
  return promise;
}

async function focusSessionMount(
  sessionId: string | null,
  composition: SessionWebComposition | null | undefined,
  workspaceId?: string,
  workspaceComposition?: SessionWebComposition,
  sidebarOnly = false,
): Promise<void> {
  const epoch = ++focusEpoch;
  const runtimeAtStart = runtimeEpoch;
  focusedSessionComposition =
    sessionId === null ? undefined : { sessionId, composition, workspaceId, workspaceComposition, sidebarOnly };
  activateWebPluginSession(sessionId);
  if (!sessionId || !runtime) return;
  const owner = `session:${sessionId}`;
  const started = performance.now();
  const counts: MountCounts = { loaded: 0, reused: 0, noop: 0, rebuilds: 0 };
  let outcome: MountOutcome = 'superseded';
  // Identical verified bytes can serve both mounts, but they cannot share running slots.
  const loaded = loadedMounts.get(owner);
  if (loaded && loaded.sidebarOnly !== sidebarOnly) {
    disposeMount(owner);
    counts.rebuilds += 1;
    installSessionWebPlugins(sessionId, []);
  } else if (composition === null) disposeMount(owner);
  else bumpMountEpoch(owner);
  const ownerEpoch = mountEpochs.get(owner) ?? bumpMountEpoch(owner);
  const workspaceOwner = workspaceId === undefined ? undefined : `workspace:${workspaceId}`;
  const workspaceReady =
    workspaceOwner !== undefined &&
    webPluginCompositionStore.state.mounts[workspaceOwner]?.phase === 'ready' &&
    (workspaceComposition === undefined ||
      loadedMounts.get(workspaceOwner)?.key === compositionKey(workspaceComposition));
  const sessionAlreadyLoaded =
    composition != null &&
    loadedMounts.get(owner)?.key === compositionKey(composition) &&
    webPluginCompositionStore.state.mounts[owner]?.phase === 'ready' &&
    workspaceReady;
  if (!sessionAlreadyLoaded) setMountState(owner, { phase: 'loading' });
  beginInFlightMount(owner);
  try {
    if (!workspaceId) throw new Error(`Session '${sessionId}' has no workspace identity.`);
    const session = { scope: 'session' as const, sessionId, workspaceId };
    if (composition) narrowMount(session, admittedComposition(session, composition), counts);
    if (workspaceComposition === undefined) await focusWorkspaceWebPlugins(workspaceId);
    else {
      remoteWorkspaces.add(workspaceId);
      activateWebPluginWorkspace(workspaceId);
      await mountComposition({ scope: 'workspace', workspaceId }, workspaceComposition, counts);
    }
    if (runtimeAtStart !== runtimeEpoch || ownerEpoch !== mountEpochs.get(owner)) return;
    await mountComposition({ scope: 'session', sessionId, workspaceId }, composition, counts, sidebarOnly);
    if (ownerEpoch === mountEpochs.get(owner)) outcome = 'ready';
    if (epoch === focusEpoch) activateWebPluginSession(sessionId);
  } catch (error) {
    outcome = 'error';
    if (epoch === focusEpoch && runtimeAtStart === runtimeEpoch) {
      setMountState(`session:${sessionId}`, { phase: 'error', error: compositionError(error) });
    }
    throw error;
  } finally {
    endInFlightMount(owner);
    if (runtimeAtStart === runtimeEpoch) reportMounts('session', outcome, started, counts);
  }
}

export const MAX_UNHELD_SESSION_PLUGIN_MOUNTS = 8;

/** Evicts oldest unheld session plugin mounts and registrations above `maxUnheld`; never evicts host or workspace mounts. */
export function evictUnheldSessionWebPlugins(
  heldSessionIds: ReadonlySet<string>,
  maxUnheld = MAX_UNHELD_SESSION_PLUGIN_MOUNTS,
): string[] {
  const unheld: string[] = [];
  for (const owner of loadedMounts.keys()) {
    if (!owner.startsWith('session:')) continue;
    const sessionId = owner.slice('session:'.length);
    if (heldSessionIds.has(sessionId)) continue;
    if (focusedSessionComposition?.sessionId === sessionId) continue;
    if (pendingMounts.has(owner)) continue;
    unheld.push(sessionId);
  }
  if (unheld.length <= maxUnheld) return [];
  const toEvict = unheld.slice(0, unheld.length - maxUnheld);
  for (const sessionId of toEvict) {
    const owner = `session:${sessionId}`;
    disposeMount(owner);
    deleteMountState(owner);
    removeSessionWebPlugins(sessionId);
  }
  return toEvict;
}

export function removeSessionWebPluginRuntime(sessionId: string): void {
  focusEpoch += 1;
  if (focusedSessionComposition?.sessionId === sessionId) focusedSessionComposition = undefined;
  const owner = `session:${sessionId}`;
  disposeMount(owner);
  deleteMountState(owner);
  removeSessionWebPlugins(sessionId);
}

/** Owns the three scope lifecycles for this transport connection. */
export function startSessionWebPluginRuntime(
  hostRuntime: WebPluginRuntime,
  source: WebCompositionSource = hubCompositions,
  logger: WebLogger = defaultWebLogger,
): () => void {
  runtimeEpoch += 1;
  compositionRefresh = undefined;
  runtime = hostRuntime;
  compositionSource = source;
  webPluginCompositionStore.setState(() => ({ phase: 'loading', mounts: {} }));
  const refresh = () => {
    void refreshWebPluginCompositions().catch((error: unknown) => logger.error(error));
  };
  const unsubscribe = hostRuntime.onHubConnected(refresh);
  refresh();
  return () => {
    runtimeEpoch += 1;
    focusEpoch += 1;
    compositionRefresh = undefined;
    unsubscribe();
    for (const key of loadedMounts.keys()) {
      disposeMount(key);
      if (key.startsWith('session:')) removeSessionWebPlugins(key.slice('session:'.length));
      if (key.startsWith('workspace:')) removeWorkspaceWebPlugins(key.slice('workspace:'.length));
    }
    installHostWebPlugins([]);
    visibleStyleMount = { scope: 'host' };
    visibleAppMount = { scope: 'host' };
    focusedWorkspaceId = null;
    focusedSessionComposition = undefined;
    for (const controller of styleControllers.values()) controller.abort();
    styleControllers.clear();
    mountEpochs.clear();
    inFlightMountCounts.clear();
    remoteWorkspaces.clear();
    remoteAdmission.clear();
    hasAuthoritativeInventory = false;
    remoteCompositions = undefined;
    runtime = undefined;
    compositionSource = hubCompositions;
    activateWebPluginSession(null);
    activateWebPluginWorkspace(null);
    webPluginCompositionStore.setState(() => ({ phase: 'idle', mounts: {} }));
  };
}
