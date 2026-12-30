import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoBrowserTarget } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { BrowserProviderFailure } from '../../dataTypes/browseErrors';
import { runProvider } from '../browse';
import { BROWSER_ACCESS } from '../browserNamespace/access';
import type { EdgeBrowserNamespaceOptions } from './type';

const MAX_URL_CHARS = 2048;
const MAX_SELECTOR_CHARS = 1000;
const MAX_VALUE_CHARS = 10_000;
const MAX_KEY_CHARS = 32;
const MAX_INSTRUCTIONS_CHARS = 500;
const MAX_ID_CHARS = 200;
const MAX_HANDOFF_MINUTES = 30;

const DECLARATIONS = `/** What an action aims at: a CSS selector, visible text (substring), or an ARIA role with an optional accessible name. */
type Target = { selector: string } | { text: string } | { role: string; name?: string };
interface Tab {
  /** Stable while the remote browser lives. Omit pageId to use the most recent tab. */
  pageId: string;
  url: string;
  status?: number;
  title: string;
}

declare const browser: {
  /** Opens url in a tab (a new one with newPage). reconnected: false means the previous browser was lost: tabs and sign-ins are gone. */
  navigate(input: { url: string; pageId?: string; newPage?: boolean }): Promise<Tab & { reconnected?: false; reason?: string }>;
  /** Visible text, accessibility tree and links of a tab, capped. */
  snapshot(input?: { pageId?: string }): Promise<Tab & { text: string; aria: string; links: { text: string; href: string }[]; truncated: boolean }>;
  click(input: { target: Target; pageId?: string }): Promise<Tab>;
  /** Types into a field. Use {{ secret.ALIAS }} for an authorized profile credential; values stay host-side. Raw password fields need handoff. */
  fill(input: { target: Target; value: string; pageId?: string }): Promise<Tab>;
  /** A key name such as "Enter", "Tab" or "ArrowDown". */
  pressKey(input: { key: string; pageId?: string }): Promise<Tab>;
  /** Shows a PNG of the tab to you in this exec result. Resolves to tab info, not image data. */
  screenshot(input?: { pageId?: string; fullPage?: boolean }): Promise<Tab & { shown: boolean; warning?: string }>;
  listPages(): Promise<Tab[]>;
  closePage(input?: { pageId?: string }): Promise<void>;
  /** Closes the browser and stops metering. Tabs and sign-ins are gone. */
  closeOwnedPages(): Promise<void>;
  /** Sends the person a short-lived link to watch and control a tab. You never see the link. Main agent, person present. */
  liveView(input?: { pageId?: string }): Promise<{ sent: true; expiresAt: string }>;
  /** Asks the person to act on a tab (sign-in, MFA, CAPTCHA) and returns at once; poll handoffStatus. Main agent, person present. */
  handoff(input: { instructions: string; pageId?: string; timeoutMinutes?: number }): Promise<{ handoffId: string; sent: true; expiresAt: string }>;
  handoffStatus(input: { handoffId: string }): Promise<{ state: 'pending' | 'done' | 'failed' | 'timedOut'; tab?: Tab }>;
};`;

type Fields = Record<string, unknown>;

function fields(method: string, input: unknown, allowed: readonly string[], optional = false): Fields {
  if (input === undefined && optional) return {};
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw new TypeError(`browser.${method} expects an object.`);
  const unknown = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new TypeError(`browser.${method} does not take "${unknown}".`);
  return input as Fields;
}

function text(method: string, name: string, value: unknown, max: number, required: boolean): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value || value.length > max)
    throw new TypeError(`browser.${method} ${name} must be nonempty text of at most ${max} characters.`);
  return value;
}

function flag(method: string, name: string, value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean')
    throw new TypeError(`browser.${method} ${name} must be a boolean.`);
  return value;
}

function pageId(method: string, value: unknown): { pageId?: string } {
  const id = text(method, 'pageId', value, MAX_ID_CHARS, false);
  return id === undefined ? {} : { pageId: id };
}

/** Only the three closed shapes, so no other field reaches the host. */
function target(method: string, value: unknown): PoBrowserTarget {
  const shape = fields(method, value, ['selector', 'text', 'role', 'name']);
  const keys = Object.keys(shape).sort().join(',');
  const part = (name: string) => text(method, `target.${name}`, shape[name], MAX_SELECTOR_CHARS, true)!;
  if (keys === 'selector') return { selector: part('selector') };
  if (keys === 'text') return { text: part('text') };
  if (keys === 'role') return { role: part('role') };
  if (keys === 'name,role') return { role: part('role'), name: part('name') };
  throw new TypeError(`browser.${method} target must be { selector }, { text } or { role, name? }.`);
}

function requirePerson(method: string, run: PoCodemodeRun): void {
  if (run.caller !== 'main' || run.interaction !== 'interactive')
    throw new Error(`browser.${method} needs the main agent with the person present.`);
}

/**
 * The session's persistent remote browser (`po/browser-session`), for hosts without live objects.
 * Portable: JSON in, JSON out, keyed by pageId. Live View links go to the person, never to the model.
 */
export function createEdgeBrowserNamespace(options: EdgeBrowserNamespaceOptions): PoCodemodeNamespace {
  const { browser, environment } = options;
  const assertIsolated = () => {
    if (environment && environment.supportsEnvironmentIsolation !== true) {
      throw new Error('Remote browser adapter cannot guarantee environment state isolation.');
    }
  };
  return {
    name: 'browser',
    guide: 'codemode-how-to-browse',
    summary:
      'Drive a persistent remote browser for this session: navigate, snapshot, click, fill, pressKey, screenshot by pageId; liveView and handoff send the person a link to watch or sign in.',
    declarations: DECLARATIONS,
    portable: true,
    access: BROWSER_ACCESS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Browser namespace belongs to another session.');
      const disposal = new AbortController();
      const lifetime = AbortSignal.any([run.signal, disposal.signal]);
      run.onDispose(() => disposal.abort(new Error('Browser namespace run is disposed.')));
      function execute<A>(task: Effect.Effect<A, BrowserProviderFailure>) {
        if (!environment) return runProvider(task, lifetime);
        return runProvider(
          Effect.gen(function* () {
            assertIsolated();
            const binding = yield* tryBrowser(() => environment.resolve(lifetime));
            if (binding.signal.aborted || !environment.isCurrent(binding)) {
              throw new Error('The session environment changed; retry with fresh browser handles.');
            }
            const result = yield* environment.withEnvironment
              ? tryBrowser(() =>
                  environment.withEnvironment!(binding.signal, () =>
                    runProvider(task, AbortSignal.any([binding.signal, lifetime])),
                  ),
                )
              : task.pipe(Effect.interruptible);
            if (binding.signal.aborted || !environment.isCurrent(binding)) {
              throw new Error('The session environment changed; discarding stale browser result.');
            }
            return result;
          }),
          lifetime,
        );
      }
      return {
        navigate: (input: unknown) =>
          execute(
            Effect.gen(function* () {
              const value = fields('navigate', input, ['url', 'pageId', 'newPage']);
              const newPage = flag('navigate', 'newPage', value.newPage);
              return yield* tryBrowser(() =>
                browser.navigate(
                  {
                    url: text('navigate', 'url', value.url, MAX_URL_CHARS, true)!,
                    ...pageId('navigate', value.pageId),
                    ...(newPage === undefined ? {} : { newPage }),
                  },
                  lifetime,
                ),
              );
            }),
          ),
        snapshot: (input?: unknown) =>
          execute(
            tryBrowser(() =>
              browser.snapshot(pageId('snapshot', fields('snapshot', input, ['pageId'], true).pageId), lifetime),
            ),
          ),
        click: (input: unknown) =>
          execute(
            Effect.gen(function* () {
              const value = fields('click', input, ['target', 'pageId']);
              return yield* tryBrowser(() =>
                browser.click({ target: target('click', value.target), ...pageId('click', value.pageId) }, lifetime),
              );
            }),
          ),
        fill: (input: unknown) =>
          execute(
            Effect.gen(function* () {
              const value = fields('fill', input, ['target', 'value', 'pageId']);
              const fillValue = value.value;
              if (typeof fillValue !== 'string' || fillValue.length > MAX_VALUE_CHARS)
                throw new TypeError(`browser.fill value must be text of at most ${MAX_VALUE_CHARS} characters.`);
              return yield* tryBrowser(() =>
                browser.fill(
                  { target: target('fill', value.target), value: fillValue, ...pageId('fill', value.pageId) },
                  lifetime,
                  run.operationSignal,
                ),
              );
            }),
          ),
        pressKey: (input: unknown) =>
          execute(
            Effect.gen(function* () {
              const value = fields('pressKey', input, ['key', 'pageId']);
              return yield* tryBrowser(() =>
                browser.pressKey(
                  {
                    key: text('pressKey', 'key', value.key, MAX_KEY_CHARS, true)!,
                    ...pageId('pressKey', value.pageId),
                  },
                  lifetime,
                ),
              );
            }),
          ),
        screenshot: (input?: unknown) =>
          execute(
            Effect.gen(function* () {
              const value = fields('screenshot', input, ['pageId', 'fullPage'], true);
              const fullPage = flag('screenshot', 'fullPage', value.fullPage);
              if (!run.emitImage)
                throw new Error('browser.screenshot needs a host that shows images; use browser.snapshot.');
              const { data, mimeType, ...tab } = yield* tryBrowser(() =>
                browser.screenshot(
                  { ...pageId('screenshot', value.pageId), ...(fullPage === undefined ? {} : { fullPage }) },
                  lifetime,
                ),
              );
              const shown = run.emitImage({ data, mimeType });
              return shown.emitted ? { ...tab, shown: true } : { ...tab, shown: false, warning: shown.warning };
            }),
          ),
        listPages: () => execute(tryBrowser(() => browser.listPages(lifetime))),
        closePage: (input?: unknown) =>
          execute(
            tryBrowser(() =>
              browser.closePage(pageId('closePage', fields('closePage', input, ['pageId'], true).pageId), lifetime),
            ),
          ),
        closeOwnedPages: () => execute(tryBrowser(() => browser.close())),
        liveView: (input?: unknown) =>
          execute(
            Effect.gen(function* () {
              requirePerson('liveView', run);
              const view = yield* tryBrowser(() =>
                browser.liveView(pageId('liveView', fields('liveView', input, ['pageId'], true).pageId), lifetime),
              );
              yield* tryBrowser(async () =>
                options.notify({
                  title: 'Live view of the browser',
                  body: `Watch or take over: ${view.url}`,
                  localization: {
                    title: { key: 'browse.notice.liveViewTitle', fallback: 'Live view of the browser' },
                    body: {
                      key: 'browse.notice.liveViewBody',
                      fallback: 'Watch or take over: {url}',
                      vars: { url: view.url },
                    },
                  },
                  level: 'info',
                }),
              );
              return { sent: true, expiresAt: view.expiresAt };
            }),
          ),
        handoff: (input: unknown) =>
          execute(
            Effect.gen(function* () {
              requirePerson('handoff', run);
              const value = fields('handoff', input, ['instructions', 'pageId', 'timeoutMinutes']);
              const instructions = text('handoff', 'instructions', value.instructions, MAX_INSTRUCTIONS_CHARS, true)!;
              const minutes = value.timeoutMinutes;
              if (
                minutes !== undefined &&
                (typeof minutes !== 'number' ||
                  !Number.isFinite(minutes) ||
                  minutes <= 0 ||
                  minutes > MAX_HANDOFF_MINUTES)
              )
                throw new TypeError(
                  `browser.handoff timeoutMinutes must be a number above 0 and at most ${MAX_HANDOFF_MINUTES}.`,
                );
              const started = yield* tryBrowser(() =>
                browser.handoff(
                  {
                    instructions,
                    ...pageId('handoff', value.pageId),
                    ...(minutes === undefined ? {} : { timeoutMs: Math.round(minutes * 60_000) }),
                  },
                  lifetime,
                ),
              );
              // attention: the person must act, so the host may push this to their devices.
              yield* tryBrowser(async () =>
                options.notify({
                  title: 'Po needs you in the browser',
                  body: `${instructions}\n\nOpen: ${started.liveViewUrl}`,
                  localization: {
                    title: { key: 'browse.notice.handoffTitle', fallback: 'Po needs you in the browser' },
                    body: {
                      key: 'browse.notice.handoffBody',
                      fallback: '{instructions}\n\nOpen: {url}',
                      vars: { instructions, url: started.liveViewUrl },
                    },
                  },
                  ref: { kind: 'browse-handoff', id: started.handoffId },
                  level: 'info',
                  attention: true,
                }),
              );
              return { handoffId: started.handoffId, sent: true, expiresAt: started.expiresAt };
            }),
          ),
        handoffStatus: (input: unknown) =>
          execute(
            Effect.gen(function* () {
              const value = fields('handoffStatus', input, ['handoffId']);
              return yield* tryBrowser(() =>
                browser.handoffStatus(
                  { handoffId: text('handoffStatus', 'handoffId', value.handoffId, MAX_ID_CHARS, true)! },
                  lifetime,
                ),
              );
            }),
          ),
      };
    },
  };
}

function tryBrowser<A>(work: () => PromiseLike<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new BrowserProviderFailure({ cause }) });
}
