import {
  callBrowseTool,
  closePageWithinDeadline,
  createBrowseRuntime,
  runWithOwner,
  runWithSensitiveInput,
  shutdownBrowseRuntime,
  type BrowseOptions,
  type BrowseRuntime,
  type BrowseSettings,
  type BrowseToolOutput,
} from '@agimon-ai/po-browse-tool';
import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoSandboxIdentity } from '@agimon-ai/po-core/sandboxIdentity';
import {
  PO_BROWSER_CAPACITY_CONTRACT,
  type PoServerResources,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Scope, Semaphore, PartitionedSemaphore } from 'effect';

import { BrowserProviderFailure } from '../../dataTypes/browseErrors';
import { runProvider } from '../browse';
export { runProvider } from '../browse';
import type { BrowseHost, BrowseHostOptions, ContainedBrowse } from './type';

/** The shared-resource key both roots acquire, so one hub runs one runtime. */
export const BROWSE_RUNTIME_RESOURCE = 'po-browse/runtime';

/** The headless cloak binary baked read-only into the shared workspace image. */
export const CONTAINED_CLOAK_BINARY = '/opt/cloak/chrome';
export const CONTAINED_REFUSAL = 'Not available in a container workspace.';
export const CONTAINED_MISSING_BINARY =
  `The container browser is missing at ${CONTAINED_CLOAK_BINARY}. ` +
  'Rebuild the workspace image; Po never downloads a browser inside a container.';
/** Cloak with no fallback, whatever the mounted config says: Chrome for Testing would download. */
const CONTAINED_SETTINGS: BrowseSettings = { engine: 'cloak', fallback: false };
const LAUNCH_TOOL = 'browser_launch';
/** Modes that need a display, the extension, or a nested engine; a container has none of them. */
const VM_OPTION_PREFIX = 'vm';
/** The image bakes cloak (Chromium) only; Playwright's Firefox and WebKit builds would download. */
const CONTAINED_REFUSED_BROWSER_TYPES: readonly unknown[] = Object.freeze(['firefox', 'webkit']);

/**
 * The contained gate, set only when the runtime's sandbox identity says it runs in a container.
 * `fs` is read at launch, so a mount never fails on it. The root passes it because it owns `po/fs`.
 */
export function readContainedBrowse(
  identity: PoSandboxIdentity | undefined,
  fs: () => FileSystem,
): ContainedBrowse | undefined {
  if (identity?.contained !== true) return undefined;
  return {
    binaryExists: async (path) => getOrThrow(await fs().exists(path, BACKGROUND_CONTEXT)),
  };
}

/** A launch input for a container: refuses what it cannot run, then forces headless playwright. */
export function containedLaunchInput(input: Record<string, unknown>): Record<string, unknown> {
  const refused =
    input.mode === 'extension' ||
    input.mode === 'vm' ||
    input.mode === 'stealth' ||
    CONTAINED_REFUSED_BROWSER_TYPES.includes(input.browserType) ||
    Object.keys(input).some((key) => key.startsWith(VM_OPTION_PREFIX));
  if (refused) throw new Error(CONTAINED_REFUSAL);
  return { ...input, mode: 'playwright', headless: true };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The host tracks the real provider promise. Interruption only stops callers waiting on it.
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return runProvider(
    tryBrowseRuntime(() => work),
    signal,
  );
}

const MAX_PENDING_PER_RESOURCE = 64;

// Isolate the unstable fair scheduler here. A caller can leave the queue, but a
// driver already dispatched holds its permit until the real promise settles.
function interactiveQueue() {
  const permits = 8;
  const pool = PartitionedSemaphore.makeUnsafe<string>({ permits });
  let pending = 0;
  return <A>(owner: string, signal: AbortSignal, driver: () => Promise<A>): Promise<A> => {
    if (pending >= permits + MAX_PENDING_PER_RESOURCE)
      return Promise.reject(new Error('Browser operation queue is full. Retry after active calls finish.'));
    pending++;
    return runProvider(tryBrowseRuntime(driver).pipe(Effect.uninterruptible, pool.withPermit(owner)), signal).finally(
      () => {
        pending--;
      },
    );
  };
}
const OWNED_PAGE_CLOSE_TIMEOUT_MS = 5_000;

/**
 * Closes explicitly owned tabs. A Playwright page that will not close is dropped anyway, so it cannot fail every later
 * close; extension registry removal still requires a successful tab-close acknowledgement.
 */
const closeOwnedPages = Effect.fnUntraced(function* (
  runtime: BrowseRuntime,
  ownerId: string,
  pageId?: string,
  browserId?: string,
) {
  const [, failures] = yield* Effect.partition(
    runtime.pageRegistry
      .findByOwner(ownerId)
      .filter(
        (entry) =>
          entry.ownerId === ownerId &&
          (browserId === undefined || entry.browserId === browserId) &&
          (pageId === undefined || entry.id === pageId),
      ),
    (entry) => {
      const close = tryBrowseRuntime<unknown>(() =>
        runWithOwner(ownerId, (): Promise<unknown> => {
          if (entry.page) return closePageWithinDeadline(entry, runtime.pageRegistry, OWNED_PAGE_CLOSE_TIMEOUT_MS);
          // Stealth registers an extension-shaped page but owns a process, not an extension link.
          const stealth = runtime.stealthLauncher.listBrowsers().find((browser) => browser.id === entry.browserId);
          if (stealth?.pageId === entry.id) return runtime.stealthLauncher.close(stealth.id);
          if (entry.mode === 'extension' || entry.mode === 'vm')
            return runtime.browserService.closeExtensionPage(entry.id, OWNED_PAGE_CLOSE_TIMEOUT_MS);
          throw new Error('Owned page "' + entry.id + '" has no closable page or extension target.');
        }),
      );
      // Playwright owns its own deadline and registry cleanup.
      return entry.page
        ? close
        : close.pipe(
            Effect.timeoutOrElse({
              duration: OWNED_PAGE_CLOSE_TIMEOUT_MS,
              orElse: () =>
                Effect.fail(new Cause.UnknownError(new Error('Owned page "' + entry.id + '" cleanup timed out.'))),
            }),
          );
    },
    { concurrency: 'unbounded' },
  );
  const errors = failures.map((error) => error.cause);
  // The reasons go in the message too: `errors` does not survive the code-mode isolate.
  if (errors.length > 0)
    return yield* Effect.fail(
      new AggregateError(errors, `Owned browser page cleanup failed: ${errors.map(message).join('; ')}`),
    );
});

function launchTarget(text: string): { browserId?: string; pageId?: string } {
  if (!text.startsWith('{')) return {};
  try {
    const { browserId, pageId } = JSON.parse(text) as { browserId?: unknown; pageId?: unknown };
    return {
      browserId: typeof browserId === 'string' ? browserId : undefined,
      pageId: typeof pageId === 'string' ? pageId : undefined,
    };
  } catch {
    return {};
  }
}

// Profile launches can race the extension handshake. Hold the permit until the
// provider settles, even if the caller has already gone away.
function createLaunchQueue() {
  const queues = new Map<string, { permit: Semaphore.Semaphore; pending: number }>();
  return <T>(
    profileName: string,
    task: Effect.Effect<T, Cause.UnknownError | BrowserProviderFailure>,
    cleanup = false,
  ) =>
    Effect.suspend(() => {
      const queue = queues.get(profileName) ?? { permit: Semaphore.makeUnsafe(1), pending: 0 };
      if (queue.pending >= MAX_PENDING_PER_RESOURCE + (cleanup ? 1 : 0))
        return Effect.fail(new Cause.UnknownError(new Error('Browser launch queue is full.')));
      queues.set(profileName, queue);
      queue.pending++;
      return task.pipe(
        Effect.uninterruptible,
        queue.permit.withPermits(1),
        Effect.ensuring(
          Effect.sync(() => {
            if (--queue.pending === 0) queues.delete(profileName);
          }),
        ),
      );
    });
}

/** Wraps a runtime with ownership-scoped calls and a bounded shutdown. Launches nothing. */
export function createBrowseHost(runtime: BrowseRuntime, options: BrowseHostOptions = {}): BrowseHost {
  const observers = Scope.makeUnsafe();
  const closing = new AbortController();
  const queueLaunch = createLaunchQueue();
  const interactive = interactiveQueue();
  const pageCleanups = new Map<string, Promise<void>>();
  // A failed retirement can leave an extension tab registered. Do not give it to a same-ID remount.
  const retiringOwners = new Map<string, symbol>();
  const isOwnerClosing = (ownerId: string) => pageCleanups.has(ownerId) || retiringOwners.has(ownerId);
  let stopped: Promise<void> | undefined;
  const { contained } = options;
  const pins = new Map<string, number>();
  let unscopedPins = 0;
  const activeWork = new Map<string, Set<Promise<unknown>>>();
  // The provider can reuse a profile id after a restart. Never retire its replacement.
  type Browser = NonNullable<ReturnType<typeof runtime.browserService.getBrowser>>;
  const generations = new Map<string, Browser>();
  const closingTargets = new Map<string, Promise<BrowseToolOutput>>();
  const queuedCloses = new Map<string, number>();
  const targetWork = new Map<string, Set<Promise<unknown>>>();
  const targetKey = (owner: string, id: string) => `${owner}\0${id}`;
  const anonymousQueue = '\0shared-extension';
  const attachments = new Map<string, Set<string>>();
  const attach = Effect.fnUntraced(function* (ownerId: string, browserId: string | undefined) {
    if (browserId === undefined) return;
    if (closing.signal.aborted) {
      // Shutdown closes a snapshot of known browsers. A launch that lands after it took that
      // snapshot needs its own bounded, best-effort release, not a new session attachment.
      if (stopped) yield* Effect.ignore(tryBrowseRuntime(() => stopped!));
      yield* tryBrowseRuntime(() =>
        runWithOwner(undefined, () =>
          runtime.browserService.getBrowser(browserId)
            ? runtime.browserService.closeBrowser(browserId)
            : runtime.stealthLauncher.close(browserId),
        ),
      ).pipe(Effect.timeout(options.shutdown?.closeTimeoutMs ?? OWNED_PAGE_CLOSE_TIMEOUT_MS), Effect.ignore);
      return;
    }
    const browser = runtime.browserService.getBrowser(browserId);
    if (browser && generations.get(browserId) !== browser) {
      generations.set(browserId, browser);
      attachments.delete(browserId);
    }
    const owners = attachments.get(browserId) ?? new Set<string>();
    owners.add(ownerId);
    attachments.set(browserId, owners);
  });
  const hasTabs = (owner: string, id: string) =>
    runtime.pageRegistry.findByBrowser(id).some((page) => page.ownerId === owner);
  const releaseOne = Effect.fnUntraced(function* (owner: string, id: string, insideLaunch = false) {
    const owners = attachments.get(id);
    if (!owners?.has(owner)) return;
    const browser = generations.get(id);
    if (owners.size > 1 && !hasTabs(owner, id)) {
      owners.delete(owner);
      return;
    }
    const release = Effect.gen(function* () {
      if (attachments.get(id) !== owners || !owners.has(owner)) return;
      const remaining = runtime.pageRegistry.findByBrowser(id);
      // A launch can land another tab while a final-page release waits in the profile queue.
      if (remaining.some((page) => page.ownerId === owner && page.browserId === id)) return;
      if (owners.size > 1) {
        owners.delete(owner);
        return;
      }
      const held = () =>
        owners.size > 1 ||
        attachments.get(id) !== owners ||
        runtime.pageRegistry.findByBrowser(id).some((page) => page.ownerId !== undefined && page.ownerId !== owner);
      if (browser)
        yield* tryBrowseRuntime(() =>
          runWithOwner(undefined, () => runtime.browserService.releaseBrowser(browser, held)),
        );
      if (attachments.get(id) !== owners) return;
      owners.delete(owner);
      if (!owners.size) {
        attachments.delete(id);
        generations.delete(id);
      }
    });
    const key = browser?.profileName ?? (browser?.mode === 'extension' ? anonymousQueue : undefined);
    yield* !insideLaunch && key ? queueLaunch(key, release, true) : release;
  });
  const releaseBrowsers = Effect.fnUntraced(function* (owner: string) {
    const [, errors] = yield* Effect.partition([...attachments.keys()], (id) => releaseOne(owner, id), {
      concurrency: 'unbounded',
    });
    if (errors.length) return yield* Effect.fail(new AggregateError(errors, 'Session browser cleanup failed.'));
  });
  const drainTarget = <E>(owner: string, id: string, work: () => Effect.Effect<BrowseToolOutput, E>) => {
    const key = targetKey(owner, id);
    const previous = closingTargets.get(key);
    const count = queuedCloses.get(key) ?? 0;
    if (count >= MAX_PENDING_PER_RESOURCE) return Promise.reject(new Error('Browser close queue is full.'));
    queuedCloses.set(key, count + 1);
    const pending = [...(targetWork.get(key) ?? [])];
    if (previous) pending.push(previous);
    const result = runProvider(
      Effect.gen(function* () {
        yield* Effect.promise(() => Promise.resolve());
        yield* Effect.forEach(pending, (item) => Effect.ignore(tryBrowseRuntime(() => item)), { discard: true });
        return yield* work();
      }),
    ).finally(() => {
      const left = queuedCloses.get(key)! - 1;
      if (left) queuedCloses.set(key, left);
      else queuedCloses.delete(key);
      if (closingTargets.get(key) === result) closingTargets.delete(key);
    });
    closingTargets.set(key, result);
    return result;
  };
  runtime.browserService.hostHolds = (id) => attachments.has(id) || pins.has(id);
  runtime.pageRegistry.holdsContext = (id) => attachments.has(id);
  const unclaimed = new Set<string>();
  const abandon = Effect.fnUntraced(function* (owner: string, id: string, pageId?: string) {
    const held = attachments.get(id)?.has(owner);
    yield* attach(owner, id);
    if (closing.signal.aborted) return;
    if (pageId) unclaimed.add(pageId);
    const closed = pageId && (yield* Effect.result(closeOwnedPages(runtime, owner, pageId)));
    if (pageId) unclaimed.delete(pageId);
    if (!held && !hasTabs(owner, id)) yield* releaseOne(owner, id, true);
    if (closed && closed._tag === 'Failure') return yield* Effect.fail(closed.failure);
  });
  runtime.browserService.abandonLaunch = async (browser, pageId) => {
    const entry = runtime.pageRegistry.get(pageId);
    if (entry?.ownerId && runtime.browserService.getBrowser(browser.id) === browser)
      await runProvider(abandon(entry.ownerId, browser.id, pageId));
  };
  const cleanupListeners = new Map<string, (message: string) => void>();
  const idleTargets = new Set<string>();
  runtime.idleCleanup.releaseIdle = async (id, pageId) => {
    const page = pageId === undefined ? undefined : runtime.pageRegistry.get(pageId);
    if (pageId !== undefined && page?.browserId !== id) return true;
    if (closing.signal.aborted || unscopedPins || pins.has(id)) return true;
    const owners = attachments.get(id);
    if (!owners) return false;
    const [, errors] = await runProvider(
      Effect.partition(
        [...owners],
        (owner) => {
          const key = targetKey(owner, id);
          if ((page && page.ownerId !== owner) || isOwnerClosing(owner) || closingTargets.has(key)) return Effect.void;
          return tryBrowseRuntime(() =>
            drainTarget(owner, id, () =>
              Effect.gen(function* () {
                // A launch or lease may have landed while the sweep waited for the drain.
                if (
                  attachments.get(id) !== owners ||
                  !owners.has(owner) ||
                  pins.has(id) ||
                  unscopedPins ||
                  (page && runtime.pageRegistry.get(page.id) !== page)
                )
                  return { text: '', images: [] };
                yield* Effect.acquireUseRelease(
                  Effect.sync(() => idleTargets.add(key)),
                  () => closeOwnedPages(runtime, owner, pageId, id),
                  () => Effect.sync(() => idleTargets.delete(key)),
                );
                if (!hasTabs(owner, id)) yield* releaseOne(owner, id);
                return { text: '', images: [] };
              }),
            ),
          ).pipe(Effect.asVoid);
        },
        { concurrency: 'unbounded' },
      ),
    );
    if (errors.length) options.onCleanupFailure?.();
    return true;
  };
  runtime.pageRegistry.onRemoved = ({ ownerId, browserId, id }) => {
    if (unclaimed.has(id)) return;
    if (!ownerId || closing.signal.aborted || isOwnerClosing(ownerId) || !attachments.get(browserId)?.has(ownerId))
      return;
    const key = targetKey(ownerId, browserId);
    const idle = idleTargets.has(key);
    const last = !hasTabs(ownerId, browserId);
    if (idle || !closingTargets.has(key)) {
      const reason = idle ? 'closed after inactivity' : 'is no longer available';
      const status = last
        ? 'No tabs remain for this session in that browser. Launch again if needed.'
        : 'Check browser.pages() before continuing.';
      cleanupListeners.get(ownerId)?.('Browser tab ' + id + ' in ' + browserId + ' ' + reason + '. ' + status);
    }
    if (!last || closingTargets.has(key)) return;
    void drainTarget(ownerId, browserId, () =>
      Effect.gen(function* () {
        if (!hasTabs(ownerId, browserId)) yield* releaseOne(ownerId, browserId);
        return { text: '', images: [] };
      }),
    ).catch(() => options.onCleanupFailure?.());
  };
  const assertOpen = (ownerId: string) => {
    if (closing.signal.aborted) throw new Error('The browser runtime is shutting down.');
    if (isOwnerClosing(ownerId)) throw new Error('The session browser pages are closing.');
  };
  const pin = (ownerId: string, input: Record<string, unknown>): (() => void) => {
    assertOpen(ownerId);
    const pageId = typeof input.pageId === 'string' ? input.pageId : undefined;
    const entry = pageId === undefined ? undefined : runtime.pageRegistry.get(pageId);
    if (pageId !== undefined && (!entry || (entry.ownerId !== undefined && entry.ownerId !== ownerId)))
      throw new Error('Browser page is not available to this session.');
    const requestedBrowser = typeof input.browserId === 'string' ? input.browserId : undefined;
    if (entry && requestedBrowser !== undefined && entry.browserId !== requestedBrowser)
      throw new Error('Browser page does not belong to the requested browser.');
    const browserId = entry?.browserId ?? requestedBrowser;
    if (browserId && closingTargets.has(targetKey(ownerId, browserId))) throw new Error('Browser pages are closing.');
    if (requestedBrowser !== undefined && !entry) {
      const pages = runtime.pageRegistry.findByBrowser(requestedBrowser);
      if (
        pages.some((page) => page.ownerId !== undefined && page.ownerId !== ownerId) &&
        !pages.some((page) => page.ownerId === ownerId)
      )
        throw new Error('Browser is not available to this session.');
    }
    if (browserId !== undefined && (pins.get(browserId) ?? 0) >= MAX_PENDING_PER_RESOURCE)
      throw new Error('Too many active operations on this browser.');
    const touch = () => {
      if (entry && entry.ownerId !== undefined && entry.ownerId !== ownerId) return;
      if (entry && runtime.pageRegistry.get(entry.id) === entry) runtime.pageRegistry.touchPage(entry.id);
      if (browserId !== undefined) {
        runtime.browserService.recordBrowserActivity(browserId);
        runtime.stealthLauncher.touch(browserId);
      } else {
        // Launch/reuse has no target ID yet. Refresh only this owner's pages,
        // including pages created while the underlying operation was pending.
        for (const page of runtime.pageRegistry.findByOwner(ownerId)) {
          if (page.ownerId !== ownerId) continue;
          runtime.pageRegistry.touchPage(page.id);
          runtime.browserService.recordBrowserActivity(page.browserId);
          runtime.stealthLauncher.touch(page.browserId);
        }
      }
    };
    // Ownership is checked before either activity or pins can be changed.
    touch();
    if (browserId === undefined) unscopedPins += 1;
    else pins.set(browserId, (pins.get(browserId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      touch();
      if (browserId === undefined) unscopedPins -= 1;
      else {
        const count = pins.get(browserId)! - 1;
        if (count === 0) pins.delete(browserId);
        else pins.set(browserId, count);
      }
    };
  };
  const track = <T>(ownerId: string, release: () => void, work: () => T, id?: string): T => {
    const key = id && targetKey(ownerId, id);
    try {
      const result = work();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        const pending = activeWork.get(ownerId) ?? new Set<Promise<unknown>>();
        activeWork.set(ownerId, pending);
        const targeted = key ? (targetWork.get(key) ?? new Set<Promise<unknown>>()) : undefined;
        if (key && targeted) targetWork.set(key, targeted);
        const settled = Promise.resolve(result)
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            release();
            targeted?.delete(settled);
            if (key && !targeted?.size) targetWork.delete(key);
            pending.delete(settled);
            if (pending.size === 0) activeWork.delete(ownerId);
          });
        pending.add(settled);
        targeted?.add(settled);
      } else release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  };
  // This timer starts outside tool owner contexts and never self-exits the Po host.
  runWithOwner(undefined, () =>
    runtime.idleCleanup.start(undefined, (browserId) => unscopedPins > 0 || pins.has(browserId)),
  );
  return {
    runtime,
    observers,
    contained: contained !== undefined,
    closing: closing.signal,
    isOwnerClosing,
    observeCleanup(owner, listener) {
      cleanupListeners.set(owner, listener);
      return () => {
        if (cleanupListeners.get(owner) === listener) cleanupListeners.delete(owner);
      };
    },
    call(ownerId, toolName, input, signal, policy, unattended, environmentId) {
      const tool = runtime.tools[toolName];
      if (!tool) return Promise.reject(new Error(`Unknown browser tool "${toolName}".`));
      const either = AbortSignal.any([signal, closing.signal]);
      if (either.aborted) return Promise.reject(new Error(message(either.reason)));
      // A remount's cleanup retry may have failed while the extension was offline.
      // Retry once on explicit launch, never while retirement is still draining work.
      if (
        toolName === LAUNCH_TOOL &&
        retiringOwners.has(ownerId) &&
        !pageCleanups.has(ownerId) &&
        ownerId.startsWith('po-')
      ) {
        return this.closeOwnedPages(ownerId.slice(3)).then(() => {
          assertOpen(ownerId);
          return this.call(ownerId, toolName, input, signal, policy, unattended, environmentId);
        });
      }
      if (toolName === 'browser_close' || toolName === 'browser_close_page') {
        const page =
          toolName === 'browser_close_page' && typeof input.pageId === 'string'
            ? runtime.pageRegistry.get(input.pageId)
            : undefined;
        const id = toolName === 'browser_close_page' ? page?.browserId : input.browserId;
        if (typeof id !== 'string' || !id || (page && page.ownerId !== ownerId))
          return Promise.reject(new Error('Browser is not available to this session.'));
        try {
          assertOpen(ownerId);
        } catch (error) {
          return Promise.reject(error);
        }
        if (!attachments.get(id)?.has(ownerId) && !hasTabs(ownerId, id)) {
          // An idempotent release reveals nothing about other owners or the existence of this id.
          if (!page)
            return Promise.resolve({
              text: JSON.stringify({ pagesRemoved: 0, message: 'No owned tabs to release.' }),
              images: [],
            });
          return Promise.reject(new Error('Browser page is not available to this session.'));
        }
        const expected = generations.get(id);

        const work = drainTarget(ownerId, id, () =>
          Effect.gen(function* () {
            if (expected && generations.get(id) !== expected) {
              if (!generations.has(id) && !page)
                return { text: JSON.stringify({ pagesRemoved: 0, message: 'Browser already released.' }), images: [] };
              throw new Error('Browser generation changed.');
            }
            if (page) {
              if (runtime.pageRegistry.get(page.id) !== page) throw new Error('Browser page is no longer available.');
              const stealth = runtime.stealthLauncher.listBrowsers().some((browser) => browser.pageId === page.id);
              const close: Effect.Effect<
                BrowseToolOutput,
                AggregateError | Cause.UnknownError | BrowserProviderFailure
              > = stealth
                ? closeOwnedPages(runtime, ownerId, page.id).pipe(
                    Effect.as<BrowseToolOutput>({
                      text: JSON.stringify({ closedPageId: page.id, browserId: id }),
                      images: [],
                    }),
                  )
                : tryBrowseRuntime(() => runWithOwner(ownerId, () => callBrowseTool(tool, input)));
              const closed = yield* Effect.result(close);
              if (!hasTabs(ownerId, id)) yield* releaseOne(ownerId, id);
              if (closed._tag === 'Failure') return yield* Effect.fail(closed.failure);
              const output = closed.success;
              if (!hasTabs(ownerId, id) && !runtime.browserService.getBrowser(id)) {
                output.text = JSON.stringify({
                  ...JSON.parse(output.text),
                  browserKeptOpen: false,
                  profileStateSaved: !!page.profileName,
                  message: 'Last tab closed and browser released.',
                });
              }
              return output;
            }
            const pagesRemoved = runtime.pageRegistry.findByBrowser(id).filter((p) => p.ownerId === ownerId).length;
            const closed = yield* Effect.result(closeOwnedPages(runtime, ownerId, undefined, id));
            if (!hasTabs(ownerId, id)) yield* releaseOne(ownerId, id);
            if (closed._tag === 'Failure') return yield* Effect.fail(closed.failure);
            return {
              text: JSON.stringify({
                pagesRemoved,
                ...(!runtime.browserService.getBrowser(id) ? { closedBrowserId: id } : {}),
                message: 'Released this session’s browser tabs.',
              }),
              images: [],
            };
          }),
        );
        return abortable(work, either);
      }
      let release: () => void;
      try {
        release = pin(ownerId, input);
      } catch (error) {
        return Promise.reject(error);
      }
      const run = (toolInput: Record<string, unknown>) => {
        // A contained binary probe can finish after shutdown has started.
        if (either.aborted) return Promise.reject(either.reason);
        return runWithOwner(
          ownerId,
          () =>
            policy
              ? runWithSensitiveInput(policy, () => callBrowseTool(tool, toolInput))
              : callBrowseTool(tool, toolInput),
          undefined,
          undefined,
          unattended,
          undefined,
          environmentId,
        );
      };
      const work = track(
        ownerId,
        release,
        () => {
          if (toolName !== LAUNCH_TOOL) return interactive(ownerId, either, () => run(input));
          const launch = Effect.gen(function* () {
            const previous = new Set(runtime.pageRegistry.findByOwner(ownerId).map((page) => page.id));
            const gated = contained ? containedLaunchInput(input) : input;
            if (contained && !(yield* tryBrowseRuntime(() => contained.binaryExists(CONTAINED_CLOAK_BINARY))))
              return yield* new Cause.UnknownError(new Error(CONTAINED_MISSING_BINARY));
            const output = yield* tryBrowseRuntime(() => run(gated));
            const { browserId, pageId } = launchTarget(output.text);
            // A cancelled caller cannot claim its new tab. Never close an existing
            // page or a sibling session's browser. Failed acknowledgements stay
            // registered for the normal owner drain to retry.
            if (signal.aborted && !closing.signal.aborted && browserId && (!pageId || !previous.has(pageId))) {
              yield* abandon(ownerId, browserId, pageId).pipe(
                Effect.catch(() => Effect.sync(() => options.onCleanupFailure?.())),
              );
            } else {
              yield* attach(ownerId, browserId);
              if (
                pageId &&
                browserId &&
                !closing.signal.aborted &&
                !runtime.pageRegistry.get(pageId) &&
                !hasTabs(ownerId, browserId)
              )
                yield* releaseOne(ownerId, browserId, true);
            }
            return output;
          });
          const baseKey =
            typeof input.profileName === 'string'
              ? input.profileName
              : unattended && !input.proxy && !input.videoDir
                ? anonymousQueue
                : undefined;
          const key = baseKey !== undefined && environmentId !== undefined ? `${environmentId}\0${baseKey}` : baseKey;
          return key ? runProvider(queueLaunch(key, launch), either) : runProvider(launch);
        },
        typeof input.pageId === 'string'
          ? runtime.pageRegistry.get(input.pageId)?.browserId
          : typeof input.browserId === 'string'
            ? input.browserId
            : undefined,
      );
      return abortable(work, either);
    },
    pinPage(ownerId, pageId) {
      return pin(ownerId, { pageId });
    },
    runPage(ownerId, pageId, work) {
      return track(ownerId, pin(ownerId, { pageId }), work, runtime.pageRegistry.get(pageId)?.browserId);
    },
    async recoverRetirement(sessionId) {
      const ownerId = 'po-' + sessionId;
      const generation = retiringOwners.get(ownerId);
      if (!generation) return;
      const previous = pageCleanups.get(ownerId);
      if (previous) {
        try {
          await previous;
          return;
        } catch (error) {
          if (closing.signal.aborted) throw error;
          // Retry once below, joining concurrent remounts if necessary.
        }
      }
      if (retiringOwners.get(ownerId) === generation) await this.closeOwnedPages(sessionId);
    },
    closeOwnedPages(sessionId, retiring = false) {
      const ownerId = `po-${sessionId}`;
      if (retiring && !retiringOwners.has(ownerId)) retiringOwners.set(ownerId, Symbol(ownerId));
      const previous = pageCleanups.get(ownerId);
      if (previous !== undefined) return previous;
      // Publish the fence before touching the registry or taking the active-work snapshot. The
      // microtask also lets re-entrant cleanup see a tool registered as its driver returns.
      const cleanup = runProvider(
        Effect.gen(function* () {
          yield* Effect.promise(() => Promise.resolve());
          const targets = [...closingTargets].filter(([key]) => key.startsWith(ownerId + '\0'));
          yield* Effect.forEach(targets, ([, work]) => Effect.ignore(tryBrowseRuntime(() => work)), { discard: true });
          const pending = activeWork.get(ownerId);
          if (pending) yield* Effect.forEach([...pending], (item) => Effect.promise(() => item), { discard: true });
          const result = yield* Effect.result(closeOwnedPages(runtime, ownerId));
          yield* releaseBrowsers(ownerId);
          if (result._tag === 'Failure') return yield* Effect.fail(result.failure);
          if (pageCleanups.get(ownerId) === cleanup) retiringOwners.delete(ownerId);
        }),
      ).finally(() => {
        if (pageCleanups.get(ownerId) === cleanup) pageCleanups.delete(ownerId);
      });
      pageCleanups.set(ownerId, cleanup);
      return cleanup;
    },
    shutdown() {
      stopped ??= runProvider(
        Effect.gen(function* () {
          closing.abort(new Error('The browser runtime is shutting down.'));
          yield* Scope.close(observers, Exit.void);
          yield* tryBrowseRuntime(() => shutdownBrowseRuntime(runtime, options.shutdown));
        }),
      );
      return stopped;
    },
  };
}

/**
 * Runtime options from the mount: telemetry off so the runtime writes no log files, extension link on Po's port.
 * Contained: cloak only, with no fallback. cloakbrowser 0.6.2 reads `CLOAKBROWSER_BINARY_PATH` from the process
 * environment only, so the workspace image's `ENV` points it at the baked binary; nothing is set here.
 */
export function browseRuntimeOptions(
  scope: Pick<PoServerScopeService, 'resolve'>,
  context: PoApiContext,
  contained = false,
): BrowseOptions {
  const browserCapacity = {
    reserve(kind: 'context' | 'page') {
      const capacity = scope.resolve(PO_BROWSER_CAPACITY_CONTRACT);
      if (!capacity?.reserve) throw new Error('Host browser capacity is unavailable. Retry when the host is ready.');
      return capacity.reserve(kind);
    },
    async acquire(signal: AbortSignal) {
      const capacity = scope.resolve(PO_BROWSER_CAPACITY_CONTRACT);
      if (!capacity) throw new Error('Host browser capacity is unavailable. Retry when the host is ready.');
      // This scope follows the process, not the caller or a reloadable provider.
      const lifetime = Scope.makeUnsafe();
      const release = () => runProvider(Scope.close(lifetime, Exit.void));
      try {
        const permit = await runProvider(Scope.provide(capacity.acquire, lifetime), signal);
        const report = () => context.onNotice('Browser capacity cleanup failed.');
        return Object.assign(
          () => {
            void release().catch(report);
          },
          {
            launched: () => {
              void runProvider(permit.launched).catch(report);
            },
          },
        );
      } catch (error) {
        await release();
        throw error;
      }
    },
  };
  // Snapshot the admitted execution choice once per runtime, independently of live push.
  const effectExecution = context.environment?.PO_BROWSE_EFFECT_EXECUTION === '1';
  if (contained) {
    return {
      browserCapacity,
      effectExecution,
      workspaceRoot: context.workspaceRoot,
      env: { ...context.environment, OTEL_SDK_DISABLED: 'true' },
      settings: () => CONTAINED_SETTINGS,
      ...(context.serverOrigin ? { serverOrigin: () => context.serverOrigin!() } : {}),
    };
  }
  return {
    browserCapacity,
    effectExecution,
    workspaceRoot: context.workspaceRoot,
    env: { ...context.environment, OTEL_SDK_DISABLED: 'true' },
    async settings() {
      const host = scope.resolve(PO_HOST_CONFIG_CONTRACT);
      if (!host) throw new Error('Host browser settings are unavailable.');
      const { browse } = (await host.read({ lenient: true })).settings;
      return { engine: browse?.engine, fallback: browse?.fallback === 'chrome-for-testing' };
    },
    ...(context.serverOrigin ? { serverOrigin: () => context.serverOrigin!() } : {}),
  };
}

/** The first acquisition creates the hub runtime; the last release shuts it down. */
export function acquireBrowseHost(
  scope: Pick<PoServerScopeService, 'resolve'>,
  resources: PoServerResources,
  context: PoApiContext,
  contained?: ContainedBrowse,
  create: (options: BrowseOptions) => BrowseRuntime = createBrowseRuntime,
): Promise<BrowseHost> {
  return resources.acquire(
    BROWSE_RUNTIME_RESOURCE,
    () => openBrowseHost(scope, context, contained, create),
    (host) => host.shutdown(),
  );
}

/** The caller owns shutdown. Orphan recovery belongs to the persistent host registry. */
export function openBrowseHost(
  scope: Pick<PoServerScopeService, 'resolve'>,
  context: PoApiContext,
  contained?: ContainedBrowse,
  create: (options: BrowseOptions) => BrowseRuntime = createBrowseRuntime,
): BrowseHost {
  const runtime = create(browseRuntimeOptions(scope, context, contained !== undefined));
  return createBrowseHost(runtime, {
    contained,
    onCleanupFailure: () => context.onNotice('Browser cleanup failed. Retry releasing the session browser.'),
  });
}

function tryBrowseRuntime<A>(work: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new BrowserProviderFailure({ cause }) });
}
