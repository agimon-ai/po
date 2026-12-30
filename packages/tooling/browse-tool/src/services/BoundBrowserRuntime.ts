import { hasInputTemplate, parseInputTemplate, renderInputTemplate } from '@agimon-ai/po-config/inputTemplate';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { Cause, Effect, Exit, type Path, Scope, Semaphore } from 'effect';
import type { Page } from 'playwright';
import { z } from 'zod';

import {
  nodeBrowserServiceHost,
  nodeChromeForTestingHost,
  nodeDockerChromeForTestingHost,
  nodeLockFs,
  nodePaths,
} from '../container/index.js';
import { BoundBrowserError, BrowserRuntimeOperationError } from '../dataTypes/boundBrowserErrors.js';
import type { ToolDefinition } from '../types/index.js';
import { environmentPartitionSegment } from '../utils/environmentPartition.js';
import { browseLog } from '../utils/logger.js';
import type { ProxyConfig } from '../utils/proxyAuthExtension.js';
import { BrowserLockManager } from './BrowserLockManager.js';
import { BrowserService, type BrowserLaunchResult, type LaunchIdentity } from './BrowserService.js';
import { ChromeForTestingService } from './ChromeForTestingService.js';
import { ElementLocatorService, ElementSelectorSchema } from './ElementLocatorService.js';
import { PageRegistry } from './PageRegistry.js';
import { ProfileService, type BrowserProfile } from './ProfileService.js';

export interface BoundBrowserBackingOptions {
  profileName: string;
  profilesDirectory: string;
  /** Stable environment ID used to partition cookies, storageState, and userDataDir. */
  environmentId?: string;
  /** Route the bound browser through this proxy. */
  proxy?: ProxyConfig;
  /** Timezone, locale, geoip and fingerprint for every launch of the bound profile. */
  identity?: LaunchIdentity;
  paths?: Path.Path;
}

export interface BoundBrowserViewOptions {
  allowedOrigins: readonly string[];
  resolveSecret: (name: string, signal: AbortSignal, context: { origin: string }) => Promise<string>;
  readEnv?: (name: string) => string | undefined;
  /** Called once when the view starts disposing, through `dispose()` or `browser_close`, with its outcome. */
  onDispose?: (outcome: Promise<void>) => void;
}

export interface BoundBrowserRuntimeOptions extends BoundBrowserBackingOptions, BoundBrowserViewOptions {}

export interface BoundBrowserRuntime {
  readonly tools: readonly ToolDefinition[];
  execute(name: string, args: unknown, signal?: AbortSignal): Promise<CallToolResult>;
  dispose(): Promise<void>;
}

/** One browser for one profile directory, shared by every view opened on it. */
export interface BoundBrowserBacking {
  /** Views not yet disposed. The browser is saved and closed when the last one goes. */
  readonly views: number;
  /** Open tabs across every view. */
  readonly tabs: number;
  /** A restricted runtime with its own tabs, origins and secret resolver. Launches nothing. */
  view(options: BoundBrowserViewOptions): BoundBrowserRuntime;
  /** Saves and closes the browser once no view is left: the retry for a last view whose close failed. */
  close(): Promise<void>;
}

export type BoundBrowserFailure =
  | 'browser_profile_invalid'
  | 'browser_launch_failed'
  | 'browser_state_save_failed'
  | 'browser_close_failed'
  | 'browser_close_timeout';

type BackingGenerationPhase = 'idle' | 'launching' | 'ready' | 'closing' | 'closed' | 'failed' | 'quarantined';

interface BackingGeneration {
  readonly id: number;
  readonly resolvedValues: Set<string>;
  phase: BackingGenerationPhase;
}

/** What a backing shares with its views. */
interface BackingState {
  readonly options: Readonly<BoundBrowserBackingOptions>;
  readonly profile: BrowserProfile;
  readonly pages: PageRegistry;
  readonly browser: BrowserService;
  /** Active browser generation; isolates secret redaction and fences late results across restarts. */
  currentGeneration(): BackingGeneration;
  /** Generation-fenced phase transition. Ignores updates targeting a superseded generation. */
  markPhase(expectedGenerationId: number, phase: BackingGenerationPhase): void;
  /** Settles once no close of the shared browser is in flight. Never rejects. */
  closed(): Promise<void>;
  /** One view is gone: closes its tabs, or the whole browser when it was the last view. */
  release(pageIds: ReadonlySet<string>): Promise<void>;
}

const ACTION_TIMEOUT_MS = 10_000;
const pageInput = z.object({ pageId: z.string() }).strict();
const selectorInput = ElementSelectorSchema.extend({ pageId: z.string() }).strict();
const launchInput = z
  .object({
    profileName: z.string().optional(),
    mode: z.literal('playwright').optional(),
    browserType: z.enum(['chromium', 'firefox', 'webkit']).optional(),
    headless: z.boolean().optional(),
  })
  .strict();
const navigateInput = pageInput.extend({ url: z.string().max(8192) }).strict();
const fillInput = selectorInput
  .extend({
    value: z.string().max(65536),
    force: z.boolean().optional(),
    timeout: z.number().positive().max(ACTION_TIMEOUT_MS).optional(),
  })
  .strict();
const keyInput = selectorInput
  .extend({
    key: z.enum([
      'Enter',
      'Tab',
      'Escape',
      'ArrowDown',
      'ArrowUp',
      'ArrowLeft',
      'ArrowRight',
      'Backspace',
      'Delete',
      'Space',
    ]),
  })
  .strict();
const emptyInput = z.object({}).strict();
const schemas = {
  browser_launch: launchInput,
  browser_navigate: navigateInput,
  browser_fill: fillInput,
  browser_click: selectorInput,
  browser_press_key: keyInput,
  browser_new_page: emptyInput,
  browser_list_pages: emptyInput,
  browser_snapshot: pageInput,
  browser_close: emptyInput,
};
const descriptions: Record<keyof typeof schemas, string> = {
  browser_launch: 'Launch this bound profile in Playwright only. No other profiles or launch capabilities are allowed.',
  browser_navigate: 'Navigate a bound page to an HTTP(S) URL.',
  browser_fill:
    'Fill a bound input. ${secrets.NAME} is resolved only for an authorized target frame origin. Values are never returned.',
  browser_click: 'Click a control in a bound page using semantic or CSS selectors.',
  browser_press_key: 'Press a supported navigation or submit key on a bound control.',
  browser_new_page: 'Create a page in this bound profile.',
  browser_list_pages: 'List bound page IDs without URLs, titles or page contents.',
  browser_snapshot:
    'List form control UIDs and semantic metadata, never input values, HTML, screenshots or arbitrary text. Live snapshots are unavailable after secret resolution.',
  browser_close: 'Save authentication state and dispose this bound runtime.',
};

function result(data: unknown, isError = false): CallToolResult {
  return { isError, content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }] };
}

/** An error result. Only a bound failure's reason travels with it, never the error's own text. */
function failed(text: string, error: unknown): CallToolResult {
  return error instanceof BoundBrowserError
    ? { ...result(text, true), structuredContent: { reason: error.reason } }
    : result(text, true);
}

function originFor(url: string): string {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new Error('Unsupported browser origin');
  return parsed.origin;
}

async function runEffect<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
}

/** Close a late-arriving page created after abort or generation advance without masking the caller error. */
async function closeLatePage(page: Page | undefined): Promise<void> {
  if (!page || page.isClosed()) return;
  try {
    await page.close();
  } catch (error) {
    await runEffect(
      Effect.logWarning('Late page close failed; deferring cleanup to browser close', {
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
}

/** Race cancellation even when an injected resolver fails to cooperate. */
async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  // Suppress late rejections from uncooperative operations after cancellation.
  void operation.catch(() => undefined);
  signal.throwIfAborted();
  return Effect.runPromise(
    Effect.raceFirst(
      Effect.tryPromise({
        try: () => operation,
        catch: (error) => ({ _tag: 'OperationError' as const, error }),
      }),
      Effect.callback<never, { readonly _tag: 'AbortError'; readonly error: Error }>((resume) => {
        const cancel = () =>
          resume(Effect.fail({ _tag: 'AbortError', error: new Error('Browser operation cancelled') }));
        signal.addEventListener('abort', cancel, { once: true });
        return Effect.sync(() => {
          signal.removeEventListener('abort', cancel);
        });
      }),
    ),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

function checkedOrigins(origins: readonly string[]): Set<string> {
  return new Set(
    origins.map((origin) => {
      const parsed = originFor(origin);
      if (parsed !== origin) throw new Error('Bound browser requires exact HTTP(S) origins');
      return parsed;
    }),
  );
}

/**
 * Trusted host integration boundary, not a sandbox for hostile same-process code.
 * No shared daemon, PageMonitor, ToolExecutor, recording, tracing or script dispatch.
 * Approved origins are trusted secret recipients, not a sandbox against a site's
 * covert channels or network behavior. Live observations stop after resolution.
 *
 * Owns the browser of one profile directory. Nothing is locked on disk: a second backing
 * for the same directory in this process, or in another one, races on Chrome's own profile
 * lock, so a host keeps one backing per directory and hands out views.
 */
export async function createBoundBrowserBacking(options: BoundBrowserBackingOptions): Promise<BoundBrowserBacking> {
  if (typeof options.profilesDirectory !== 'string' || !options.profilesDirectory.trim())
    throw new BoundBrowserError({
      reason: 'browser_profile_invalid',
      message: 'Bound browser requires explicit profile storage',
    });
  const environmentId = options.environmentId;
  if (environmentId !== undefined) {
    try {
      environmentPartitionSegment(environmentId);
    } catch {
      throw new BoundBrowserError({
        reason: 'browser_profile_invalid',
        message: 'Bound browser environment is invalid',
      });
    }
  }
  options = Object.freeze({
    profileName: options.profileName,
    profilesDirectory: options.profilesDirectory,
    ...(environmentId === undefined ? {} : { environmentId }),
    proxy: options.proxy,
    identity: options.identity,
  });
  const paths = options.paths ?? nodePaths();
  const profiles = new ProfileService(
    {
      profilesDirectory: options.profilesDirectory,
      strictStorage: true,
      ...(environmentId === undefined ? {} : { environmentId }),
    },
    paths,
  );
  let profile: BrowserProfile;
  try {
    profile =
      (await profiles.get(options.profileName)) ??
      (await profiles.create({ name: options.profileName, browserType: 'chromium' }));
    if (profile.name !== options.profileName || !['chromium', 'firefox', 'webkit'].includes(profile.browserType))
      throw new Error('Invalid profile metadata');
  } catch {
    throw new BoundBrowserError({ reason: 'browser_profile_invalid', message: 'Bound browser profile is invalid' });
  }
  const pages = new PageRegistry();
  // CloakBrowser like the code-mode browser; falls back to Chrome for Testing unless the fingerprint is required.
  const browser = new BrowserService(
    profiles,
    pages,
    new BrowserLockManager(paths, nodeLockFs()),
    new ChromeForTestingService({}, paths, nodeChromeForTestingHost()),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { settings: () => ({ engine: 'cloak', fallback: true }) },
    undefined,
    paths,
    nodeDockerChromeForTestingHost(),
    nodeBrowserServiceHost(),
  );
  const closeLock = Semaphore.makeUnsafe(1);
  let generation: BackingGeneration = { id: 1, resolvedValues: new Set<string>(), phase: 'idle' };
  let views = 0;
  let closeBarrier: Promise<void> = Promise.resolve();

  const closeBrowser = (targetGeneration: BackingGeneration): Effect.Effect<void, BoundBrowserError> =>
    Effect.gen(function* () {
      // A superseded generation was already closed and replaced.
      if (targetGeneration.id !== generation.id) return;
      targetGeneration.phase = 'closing';
      // Inspect tracking without the live-connection lookup, which discards disconnected handles.
      // A failed process close must remain retryable even after its control connection has gone.
      const instance = browser.listBrowsers().find((candidate) => candidate.profileName === options.profileName);
      let failure: BoundBrowserFailure | undefined;
      if (instance) {
        const closeExit = yield* Effect.exit(
          Effect.tryPromise({
            try: () => browser.closeBrowser(instance.id),
            catch: (cause) => new BrowserRuntimeOperationError({ cause }),
          }),
        );
        if (Exit.isFailure(closeExit)) {
          const squashed = Cause.squash(closeExit.cause);
          const error = squashed instanceof BrowserRuntimeOperationError ? squashed.cause : squashed;
          failure =
            error instanceof Error &&
            'reason' in error &&
            (error.reason === 'browser_state_save_failed' || error.reason === 'browser_close_timeout')
              ? error.reason
              : 'browser_close_failed';
        }
        // A browser that is still up still shows what was typed into it, so its secrets stay redacted.
        // Still tracked means still up: a cloak browser has no `browser` handle to ask.
        if (browser.getBrowser(instance.id)) {
          targetGeneration.phase = 'quarantined';
          return yield* Effect.fail(
            new BoundBrowserError({
              reason: failure ?? 'browser_close_failed',
              message: 'Bound browser shutdown failed',
            }),
          );
        }
      }
      targetGeneration.resolvedValues.clear();
      targetGeneration.phase = 'closed';
      generation = { id: generation.id + 1, resolvedValues: new Set<string>(), phase: 'idle' };
      if (failure) {
        return yield* Effect.fail(
          new BoundBrowserError({ reason: failure, message: 'Bound browser state could not be saved or disposed' }),
        );
      }
    });

  /** Serialized via Effect Semaphore so a view opened during close waits for a fresh generation. */
  function close(): Promise<void> {
    const targetGeneration = generation;
    const work = runEffect(closeLock.withPermits(1)(closeBrowser(targetGeneration)));
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    closeBarrier = Promise.all([closeBarrier, settled]).then(() => undefined);
    return work;
  }

  const state: BackingState = {
    options,
    profile,
    pages,
    browser,
    currentGeneration: () => generation,
    markPhase(expectedGenerationId, phase) {
      if (generation.id === expectedGenerationId) generation.phase = phase;
    },
    closed: () => closeBarrier,
    async release(pageIds) {
      views -= 1;
      if (views === 0) return close();
      // Other views keep the browser; only this view's tabs go.
      const results = await Promise.allSettled(
        Array.from(pageIds, async (id) => {
          const page = pages.get(id)?.page;
          if (page && !page.isClosed()) await page.close();
        }),
      );
      if (results.some((outcome) => outcome.status === 'rejected'))
        throw new BoundBrowserError({
          reason: 'browser_close_failed',
          message: 'Bound browser tabs could not be closed',
        });
    },
  };
  return {
    get views() {
      return views;
    },
    get tabs() {
      return pages.list().length;
    },
    view(viewOptions) {
      const view = createView(state, viewOptions);
      views += 1;
      return view;
    },
    close() {
      if (views > 0)
        return Promise.reject(
          new BoundBrowserError({ reason: 'browser_close_failed', message: 'Bound browser still has views' }),
        );
      return close();
    },
  };
}

/** A backing with one view: the browser closes when that runtime is disposed. */
export async function createBoundBrowserRuntime(options: BoundBrowserRuntimeOptions): Promise<BoundBrowserRuntime> {
  checkedOrigins(options.allowedOrigins);
  return (await createBoundBrowserBacking(options)).view(options);
}

function createView(state: BackingState, viewOptions: BoundBrowserViewOptions): BoundBrowserRuntime {
  const { options, profile, pages, browser } = state;
  const allowedOrigins = checkedOrigins(viewOptions.allowedOrigins);
  const view = Object.freeze({ ...viewOptions });
  const locatorService = new ElementLocatorService();
  const lifecycle = new AbortController();
  const opLock = Semaphore.makeUnsafe(1);
  const viewScope = Scope.makeUnsafe();
  let launched: { readonly result: BrowserLaunchResult; readonly generationId: number } | undefined;
  const issuedPageIds = new Set<string>();
  let closing = false;
  let disposed: Promise<void> | undefined;

  // Scoped cleanup runs after any in-flight pinned operation releases opLock.
  Effect.runSync(
    Scope.addFinalizer(
      viewScope,
      opLock
        .withPermits(1)(
          Effect.tryPromise({
            try: () => state.release(issuedPageIds),
            catch: (cause) => new BrowserRuntimeOperationError({ cause }),
          }),
        )
        .pipe(Effect.catch((error) => Effect.die(error.cause))),
    ),
  );

  const tools = Object.entries(schemas).map(([name, schema]) => ({
    name,
    description: descriptions[name as keyof typeof schemas],
    inputSchema: z.toJSONSchema(schema),
  })) as ToolDefinition[];

  function getPage(id: string): Page {
    const entry = pages.get(id);
    const activeGenId = state.currentGeneration().id;
    if (
      !launched ||
      launched.generationId !== activeGenId ||
      !issuedPageIds.has(id) ||
      !entry?.page ||
      entry.profileName !== options.profileName ||
      entry.browserId !== launched.result.browserInstance.id
    )
      throw new Error('Page is not bound to this runtime');
    return entry.page;
  }

  function redact(text: string, resolvedValues: ReadonlySet<string>): string {
    let safe = text;
    for (const value of resolvedValues) if (value) safe = safe.split(value).join('[redacted]');
    return safe;
  }

  async function run(name: keyof typeof schemas, input: unknown, signal: AbortSignal): Promise<CallToolResult> {
    signal.throwIfAborted();
    // The last view may be closing the shared browser; never open a tab in a browser on its way out.
    await state.closed();
    signal.throwIfAborted();
    const activeGen = state.currentGeneration();
    const isStale = () => signal.aborted || activeGen.id !== state.currentGeneration().id;
    if (name === 'browser_launch') {
      const args = launchInput.parse(input);
      if (args.profileName && args.profileName !== options.profileName) throw new Error('Profile is not bound');
      if (args.browserType && args.browserType !== profile?.browserType)
        throw new Error('Browser type does not match profile');
      if (!launched || launched.generationId !== activeGen.id) {
        state.markPhase(activeGen.id, 'launching');
        let launchResult: BrowserLaunchResult;
        try {
          // A browser another view already launched is reused: this view gets its own tab in it.
          launchResult = await browser.launch({
            profileName: options.profileName,
            browserType: profile?.browserType,
            headless: args.headless,
            proxy: options.proxy,
            identity: options.identity,
          });
        } catch {
          state.markPhase(activeGen.id, 'failed');
          // The engine's own error text may quote the proxy, so only the reason leaves this call.
          throw new BoundBrowserError({ reason: 'browser_launch_failed', message: 'Bound browser launch failed' });
        }
        // Late result fencing: never publish a launch that settled after abort or generation advance.
        if (isStale()) {
          await closeLatePage(launchResult.page);
          signal.throwIfAborted();
          throw new Error('Browser generation changed');
        }
        launched = { result: launchResult, generationId: activeGen.id };
        issuedPageIds.add(launchResult.pageId);
        state.markPhase(activeGen.id, 'ready');
      }
      signal.throwIfAborted();
      return result({
        browserId: launched.result.browserInstance.id,
        pageId: launched.result.pageId,
        mode: 'playwright',
        // The engine's own error text may quote the proxy, so never pass it through.
        ...(launched.result.warning
          ? { warning: 'CloakBrowser could not start. Using Chrome for Testing without fingerprint protection.' }
          : {}),
      });
    }
    if (!launched || launched.generationId !== activeGen.id) throw new Error('Launch the bound browser first');
    if (name === 'browser_list_pages') {
      emptyInput.parse(input);
      return result({ pages: Array.from(issuedPageIds, (pageId) => ({ pageId })) });
    }
    if (name === 'browser_new_page') {
      emptyInput.parse(input);
      const page = await browser.newPage(launched.result.browserInstance.id);
      // Late result fencing: close orphan tabs that settled after abort or generation advance.
      if (isStale()) {
        await closeLatePage(page.page);
        signal.throwIfAborted();
        throw new Error('Browser generation changed');
      }
      issuedPageIds.add(page.pageId);
      return result({ pageId: page.pageId });
    }
    if (name === 'browser_navigate') {
      const args = navigateInput.parse(input);
      originFor(args.url);
      if (hasInputTemplate(args.url)) throw new Error('Templates are fill-only');
      await getPage(args.pageId).goto(args.url, { timeout: ACTION_TIMEOUT_MS });
      return result({ success: true });
    }
    if (name === 'browser_snapshot') {
      const args = pageInput.parse(input);
      getPage(args.pageId);
      if (activeGen.resolvedValues.size) return result('Live snapshots are unavailable after secret resolution', true);
      const controls = await getPage(args.pageId).evaluate((includeMetadata) => {
        return (
          Array.from(document.querySelectorAll('input,textarea,select,button'))
            // safety-cap: bound DOM control scan count
            .slice(0, 128)
            .map((element, index) => {
              const uid = `bound-control-${index}`;
              element.setAttribute('data-browse-tool-uid', uid);
              const tag = element.tagName.toLowerCase();
              const type = element instanceof HTMLInputElement ? element.type : tag;
              const label = includeMetadata
                ? (element.getAttribute('aria-label') ??
                  (element instanceof HTMLInputElement ? (element.labels?.[0]?.textContent ?? '') : ''))
                : undefined;
              return {
                uid,
                tag,
                type,
                ...(includeMetadata
                  ? // safety-cap: bound DOM control metadata
                    { label: label?.slice(0, 256), testId: element.getAttribute('data-testid')?.slice(0, 256) }
                  : {}),
              };
            })
        );
      }, activeGen.resolvedValues.size === 0);
      // A sibling may resolve a secret or advance the generation while the page evaluation is in flight.
      if (activeGen.id !== state.currentGeneration().id) throw new Error('Browser generation changed');
      if (activeGen.resolvedValues.size) return result('Live snapshots are unavailable after secret resolution', true);
      return result({ controls: JSON.parse(redact(JSON.stringify(controls), activeGen.resolvedValues)) as unknown });
    }
    const args =
      name === 'browser_fill'
        ? fillInput.parse(input)
        : name === 'browser_press_key'
          ? keyInput.parse(input)
          : selectorInput.parse(input);
    const page = getPage(args.pageId);
    const locator = await locatorService.locate(page, args);
    if (name === 'browser_click') {
      await locator.click({ timeout: ACTION_TIMEOUT_MS });
      return result({ success: true });
    }
    if (name === 'browser_press_key') {
      await locator.press(keyInput.parse(input).key, { timeout: ACTION_TIMEOUT_MS });
      return result({ success: true });
    }
    const fill = fillInput.parse(input);
    if (!hasInputTemplate(fill.value)) {
      await locator.fill(fill.value, { force: fill.force, timeout: fill.timeout ?? ACTION_TIMEOUT_MS });
      return result({ success: true });
    }
    const parts = parseInputTemplate(fill.value);
    // Pin the DOM element, not a locator which could retarget another frame after lookup.
    const handle = await locator.elementHandle({ timeout: ACTION_TIMEOUT_MS });
    if (!handle) throw new Error('Secret fill target is unavailable');
    try {
      const frame = await handle.ownerFrame();
      if (!frame) throw new Error('Secret fill target frame is unavailable');
      const origin = originFor(frame.url());
      if (parts.some((part) => part.kind === 'secret') && !allowedOrigins.has(origin))
        throw new Error('Secret fill origin is not authorized');
      const value = await renderInputTemplate(parts, {
        signal,
        readEnv: (name) => view.readEnv?.(name),
        resolveSecret: (name) => abortable(view.resolveSecret(name, signal, { origin }), signal),
        onResolved: (secret) => {
          // Fence secret tracking to the generation that issued the resolution.
          if (activeGen.id === state.currentGeneration().id) activeGen.resolvedValues.add(secret);
        },
      });
      signal.throwIfAborted();
      if (activeGen.id !== state.currentGeneration().id) throw new Error('Browser generation changed');
      const currentFrame = await handle.ownerFrame();
      if (frame.isDetached() || originFor(frame.url()) !== origin || currentFrame !== frame)
        throw new Error('Secret fill target changed');
      signal.throwIfAborted();
      await handle.fill(value, { force: fill.force, timeout: fill.timeout ?? ACTION_TIMEOUT_MS });
      return result({ success: true });
    } finally {
      await handle.dispose();
    }
  }

  function dispose(): Promise<void> {
    if (disposed) return disposed;
    closing = true;
    lifecycle.abort();
    disposed = runEffect(Scope.close(viewScope, Exit.void));
    view.onDispose?.(disposed);
    return disposed;
  }

  return {
    tools,
    execute(name, args, signal) {
      if (closing) return Promise.resolve(result('Bound browser runtime is disposed', true));
      if (!(name in schemas) || !Object.hasOwn(schemas, name))
        return Promise.resolve(result('Tool is not available in this bound browser runtime', true));
      if (name === 'browser_close') {
        try {
          emptyInput.parse(args);
        } catch {
          return Promise.resolve(result('Bound browser operation failed', true));
        }
        return dispose().then(
          () => result({ success: true }),
          (error: unknown) => failed('Bound browser shutdown failed', error),
        );
      }
      const operationSignal = signal ? AbortSignal.any([signal, lifecycle.signal]) : lifecycle.signal;
      return runEffect(
        opLock.withPermits(1)(
          Effect.tryPromise({
            try: async () => {
              const output = await run(name as keyof typeof schemas, args, operationSignal);
              operationSignal.throwIfAborted();
              return output;
            },
            catch: (error) => {
              if (error instanceof BoundBrowserError)
                browseLog.warn('[browse-tool] Bound browser operation failed.', { tool: name, reason: error.reason });
              return failed('Bound browser operation failed', error);
            },
          }).pipe(Effect.catch((errorResult) => Effect.succeed(errorResult))),
        ),
      );
    },
    dispose,
  };
}
