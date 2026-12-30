/// <reference lib="dom" />

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBrowseRuntime, type BrowseRuntime } from '@agimon-ai/po-browse-tool';
import type { PoCodemodeOperation, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBrowserNamespace } from '../../src/services/browserNamespace';
import { createBrowseHost } from '../../src/services/browseRuntime';
import type { BrowseHost } from '../../src/services/browseRuntime/type';
import { createBrowseBinder } from '../../src/services/browseSession';
import { hostPaths } from '../fixtures/hostPaths';

const page = (title: string, body = '') =>
  `data:text/html,${encodeURIComponent(`<title>${title}</title><body>${body}</body>`)}`;
const ONE = page('Page one', '<input id="name" placeholder="Your name">');
const TWO = page('Page two');

interface Pages {
  pageId: string;
  url: string;
  title: string;
}
interface LiveLocator {
  fill(value: string): Promise<void>;
  inputValue(): Promise<string>;
  filter(options: { has: LiveLocator }): LiveLocator;
  count(): Promise<number>;
}
interface Browser {
  readonly page: {
    locator(selector: string): LiveLocator;
    evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
  };
  launch(options: Record<string, unknown>): Promise<string>;
  navigate(options: Record<string, unknown>): Promise<string>;
  goBack(options?: Record<string, unknown>): Promise<string>;
  resolveLocator(options: Record<string, unknown>): Promise<string>;
  pages(): Pages[];
  close(options?: Record<string, unknown>): Promise<string>;
}

let runtime: BrowseRuntime | undefined;
let host: BrowseHost | undefined;
const cleanups: (() => void | Promise<void>)[] = [];
let browser: Browser | undefined;
let skipReason: string | undefined;

beforeAll(async () => {
  try {
    runtime = createBrowseRuntime({ env: { OTEL_SDK_DISABLED: 'true' } });
    host = createBrowseHost(runtime);
    const run: PoCodemodeRun = {
      sessionId: 'live-session',
      signal: new AbortController().signal,
      onDispose: (cleanup) => {
        cleanups.push(cleanup);
      },
    };
    browser = createBrowserNamespace(hostPaths, host).bind(run) as unknown as Browser;
    await browser.launch({ mode: 'playwright', headless: true, url: ONE });
  } catch (error: unknown) {
    browser = undefined;
    skipReason = `No browser could be launched: ${String(error)}`;
  }
}, 60_000);

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
  await host?.shutdown();
});

describe('the browser namespace over a real page', () => {
  it('lists the page the script just navigated to, not the one it left', async (context) => {
    if (browser === undefined) return context.skip(skipReason ?? 'no browser');
    expect(browser.pages()[0]).toMatchObject({ url: ONE, title: 'Page one' });

    await browser.navigate({ url: TWO });
    expect(browser.pages()[0]).toMatchObject({ url: TWO, title: 'Page two' });

    await browser.goBack({});
    expect(browser.pages()[0]).toMatchObject({ url: ONE, title: 'Page one' });
  });

  it('protects live locator chains and unwraps nested locator arguments for Playwright', async (context) => {
    if (browser === undefined) return context.skip(skipReason ?? 'no browser');
    const input = browser.page.locator('#name');
    await input.fill('live lease');
    expect(await input.inputValue()).toBe('live lease');
    expect(await browser.page.locator('body').filter({ has: input }).count()).toBe(1);
  });

  it('round-trips cyclic evaluate arguments and results without losing repeated references', async (context) => {
    if (browser === undefined) return context.skip(skipReason ?? 'no browser');
    interface Graph {
      self?: Graph;
      left: { value: number };
      right: { value: number };
    }
    const shared = { value: 7 };
    const graph: Graph = { left: shared, right: shared };
    graph.self = graph;
    const result = await browser.page.evaluate((arg) => {
      if (arg.self !== arg || arg.left !== arg.right) throw new Error('Argument graph identity was lost');
      const cyclic: unknown[] = [arg, arg];
      cyclic.push(cyclic);
      return cyclic;
    }, graph);
    expect(result[2]).toBe(result);
    expect(result[0]).toBe(result[1]);
    const returned = result[0] as Graph;
    expect(returned.self).toBe(returned);
    expect(returned.left).toBe(returned.right);
    expect(returned.left.value).toBe(7);
  });

  it('resolves an element named only by a CSS selector', async (context) => {
    if (browser === undefined) return context.skip(skipReason ?? 'no browser');
    const found = JSON.parse(await browser.resolveLocator({ selector: '#name' })) as {
      totalCandidates: number;
      candidates: { reasons: string[]; candidate: { id: string } }[];
    };
    expect(found.totalCandidates).toBe(1);
    expect(found.candidates[0]?.candidate.id).toBe('name');
    expect(found.candidates[0]?.reasons).toContain('selector match');
  });
});

const FORM = page(
  'Form',
  '<label for="name">Name</label><input id="name" name="name">' +
    '<label>Bio <textarea id="bio" name="bio">ab</textarea></label>' +
    '<div id="editor" contenteditable="true" aria-label="Post"><p>x</p></div>',
);

interface ReviewedPage {
  locator(selector: string): LiveLocator & {
    locator(selector: string): LiveLocator;
    textContent(): Promise<string>;
    focus(): Promise<void>;
  };
  fill(selector: string, value: string): Promise<void>;
  keyboard: { type(text: string): Promise<void>; press(key: string): Promise<void> };
}

it('continues reviewed form actions after a profile secret without exposing the value', async (context) => {
  if (!host || !browser) return context.skip(skipReason ?? 'no browser');
  let continued = false;
  const server = createServer((request, response) => {
    if (request.url === '/continued') {
      continued = true;
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<input type="password" id="pw"><input id="next"><button>Go</button>
      <script>document.querySelector('button').onclick = () => {
        if (document.querySelector('#pw').value && document.querySelector('#next').value === 'continued') {
          fetch('/continued');
        }
      }</script>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback port');
  const origin = 'http://127.0.0.1:' + address.port;
  const secret = 'fixture-only-password';
  let locked = false;
  const operations: string[] = [];
  const run: PoCodemodeRun = {
    sessionId: 'sensitive-action-test',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: (cleanup) => {
      cleanups.push(cleanup);
    },
    operation: async (call, perform) => {
      operations.push(call.name);
      return { value: await perform(call.args), notes: [] };
    },
  };
  const captures = await mkdtemp(join(tmpdir(), 'po-sensitive-'));
  const actions = createBrowserNamespace(
    hostPaths,
    host,
    {
      get locked() {
        return locked;
      },
      stale: false,
      opened() {},
      released() {
        locked = false;
      },
      launchInput: async (input) => input,
      redact: (text) => text.replaceAll(secret, '[redacted]'),
      policy: (signal) => ({
        allowedOrigins: [origin],
        generation: 1,
        currentGeneration: () => 1,
        signal,
        resolveSecret: async () => secret,
        readEnv: () => undefined,
        onResolved: () => {
          locked = true;
        },
      }),
    },
    async () => captures,
  ).bind(run) as unknown as Browser & {
    screenshot(): Promise<unknown>;
    fill(input: { selector: string; value: string }): Promise<string>;
    click(input: { selector: string }): Promise<string>;
  };
  try {
    await actions.launch({ mode: 'playwright', headless: true, url: origin });
    const password = actions.page.locator('#pw');
    const output = await actions.fill({ selector: '#pw', value: '{{ secrets.PASSWORD }}' });
    expect(locked).toBe(true);
    expect(output).not.toContain(secret);
    await expect(async () => password.inputValue()).rejects.toThrow();
    const screenshot = await actions.screenshot();
    expect(JSON.stringify(screenshot)).not.toContain(secret);
    expect(await readdir(captures)).toHaveLength(1);
    operations.length = 0;
    await actions.page.locator('#next').fill('continued');
    await actions.click({ selector: 'button' });
    expect(operations.length).toBeGreaterThanOrEqual(2);
    await expect.poll(() => continued).toBe(true);
  } finally {
    server.close();
    server.closeAllConnections();
    try {
      await actions.close();
    } finally {
      await rm(captures, { recursive: true, force: true });
    }
  }
}, 30_000);

describe('plugin operation hooks on live input', () => {
  const operations: PoCodemodeOperation[] = [];
  const notes: string[] = [];
  let rendered: Awaited<ReturnType<NonNullable<PoCodemodeOperation['capture']>>>;
  let reviewed: { readonly page: ReviewedPage; launch(options: Record<string, unknown>): Promise<string> } | undefined;

  beforeAll(async () => {
    if (host === undefined || browser === undefined) return;
    const signal = new AbortController().signal;
    const run: PoCodemodeRun = {
      sessionId: 'live-session',
      signal,
      caller: 'main',
      onDispose: (cleanup) => {
        cleanups.push(cleanup);
      },
      note: (message) => {
        notes.push(message);
      },
      operation: async (call, perform) => {
        operations.push(call);
        const text = call.content?.text ?? '';
        if (text.includes('forbidden')) throw new Error('Blocked by fixture hook');
        const value = await perform(call.args);
        if (call.facts?.['field.kind'] === 'richtext') {
          rendered = await call.capture?.();
          throw new Error('Fixture after hook found an issue');
        }
        return { value, notes: text.includes('careful') ? ['Fixture hook note'] : [] };
      },
    };
    reviewed = createBrowserNamespace(hostPaths, host).bind(run) as unknown as typeof reviewed;
    await reviewed!.launch({ mode: 'playwright', headless: true, url: FORM });
  }, 60_000);

  const reset = () => {
    operations.length = 0;
    notes.length = 0;
  };

  it('keeps locator chains synchronous', (context) => {
    if (reviewed === undefined) return context.skip(skipReason ?? 'no browser');
    const chained = reviewed.page.locator('body').locator('#name');
    expect(typeof (chained as unknown as { then?: unknown }).then).toBe('undefined');
    expect(typeof chained.fill).toBe('function');
  });

  it('lets a plugin block a locator fill before mutation', async (context) => {
    if (reviewed === undefined) return context.skip(skipReason ?? 'no browser');
    reset();
    const input = reviewed.page.locator('#name');
    await expect(input.fill('forbidden')).rejects.toThrow('Blocked by fixture hook');
    expect(await input.inputValue()).toBe('');
    expect(operations[0]).toMatchObject({
      facts: { action: 'fill', 'field.kind': 'text', 'field.name': 'name' },
      content: { text: 'forbidden' },
    });
  });

  it('fills through page.fill and passes warnings to the run as notes', async (context) => {
    if (reviewed === undefined) return context.skip(skipReason ?? 'no browser');
    reset();
    await reviewed.page.fill('#name', 'careful now');
    expect(await reviewed.page.locator('#name').inputValue()).toBe('careful now');
    expect(notes).toEqual(['Fixture hook note']);
  });

  it('dispatches keyboard typing with the focused field and caret', async (context) => {
    if (reviewed === undefined) return context.skip(skipReason ?? 'no browser');
    reset();
    await reviewed.page.locator('#bio').focus();
    await reviewed.page.keyboard.press('Home');
    await reviewed.page.keyboard.press('ArrowRight');
    await reviewed.page.keyboard.type('X');
    expect(operations.map(({ name }) => name)).toEqual([
      'browser.live.focus',
      'browser.pressKey',
      'browser.pressKey',
      'browser.type',
    ]);
    expect(operations[3]).toMatchObject({
      facts: { action: 'type', 'field.name': 'bio' },
      content: { text: 'aXb', inserted: 'X' },
    });
    expect(await reviewed.page.locator('#bio').inputValue()).toBe('aXb');
  });

  it('captures the rendered field and its page for a plugin after hook without undoing the fill', async (context) => {
    if (reviewed === undefined) return context.skip(skipReason ?? 'no browser');
    reset();
    const editor = reviewed.page.locator('#editor');
    await expect(editor.fill('Hello')).rejects.toThrow('Fixture after hook found an issue');
    expect(await editor.textContent()).toBe('Hello');
    expect(rendered).toMatchObject({
      facts: { 'field.kind': 'richtext' },
      content: { images: [{ mimeType: 'image/jpeg' }, { mimeType: 'image/jpeg' }] },
    });
  });
});

describe('pre-action inspection via the session service', () => {
  it('reads an edited composer and crops its button before blocking Reply without moving the snapshot baseline', async (context) => {
    if (host === undefined || browser === undefined) return context.skip(skipReason ?? 'no browser');
    const namespace = createBrowserNamespace(hostPaths, host);
    const signal = new AbortController().signal;
    const hookRun = {
      sessionId: 'live-session',
      signal,
      onDispose: (cleanup: () => void | Promise<void>) => {
        cleanups.push(cleanup);
      },
    };
    const looking = createBrowseBinder(namespace, hookRun.sessionId)(hookRun);
    let draftRef: string | undefined;
    let actionPage: string | undefined;
    const actions = namespace.bind({
      ...hookRun,
      operation: async (call, perform) => {
        const facts = call.facts ?? {};
        if (call.name === 'browser.fill') draftRef = facts['target.ref'];
        if (call.name === 'browser.pressKey') expect(facts['target.ref']).toBe(draftRef);
        if (call.name === 'browser.click') {
          expect(facts).toMatchObject({ pageId: actionPage, 'target.accessibleName': 'Reply' });
          const pageId = facts.pageId;
          const ref = facts['target.ref'];
          expect(ref).toBeTruthy();
          expect(draftRef).toBeTruthy();
          expect(await looking.inspect({ pageId, ref: draftRef })).toMatchObject({
            text: 'Changed after review',
            structure: 'p: Changed after review',
            textTruncated: false,
          });
          expect(await looking.inspect({ pageId, role: 'textbox', name: 'Post text' })).toMatchObject({
            ref: draftRef,
          });
          expect(await looking.screenshot({ pageId, ref: draftRef })).toMatchObject({ mimeType: 'image/jpeg' });
          expect(await looking.screenshot({ pageId, ref })).toMatchObject({ mimeType: 'image/jpeg' });
          expect(await looking.snapshot({ pageId })).toContain('Changed headline');
          throw new Error('Blocked Reply before effect');
        }
        return { value: await perform(call.args), notes: [] };
      },
    }) as unknown as Browser & {
      snapshot(input?: { pageId?: string }): Promise<string>;
      fill(input: { pageId: string; selector: string; value: string }): Promise<string>;
      click(input: { pageId: string; selector: string }): Promise<string>;
      pressKey(input: { pageId: string; key: string; element?: { selector: string } }): Promise<string>;
    };
    await actions.launch({
      mode: 'playwright',
      headless: true,
      url: page(
        'Composer',
        '<h1>Initial headline</h1><div id="editor" role="textbox" aria-label="Post text" contenteditable="true"></div>' +
          `<button id="reply" onclick="this.dataset.submitted='yes'">Reply</button><button>Like</button>`,
      ),
    });
    actionPage = actions.pages().find((entry) => entry.title === 'Composer')?.pageId;
    if (!actionPage) throw new Error('Missing composer page');
    await actions.fill({ pageId: actionPage, selector: '#editor', value: 'Reviewed' });
    await actions.pressKey({ pageId: actionPage, key: 'Enter', element: { selector: '#editor' } });
    await actions.pressKey({ pageId: actionPage, key: 'Enter' });
    expect(await actions.snapshot({ pageId: actionPage })).toContain('Initial headline');
    await actions.page.evaluate(() => {
      document.querySelector('#editor')!.innerHTML = '<p>Changed after review</p>';
      document.querySelector('h1')!.textContent = 'Changed headline';
    }, undefined);
    await expect(actions.click({ pageId: actionPage, selector: '#reply' })).rejects.toThrow(
      'Blocked Reply before effect',
    );
    expect(await actions.snapshot({ pageId: actionPage })).toContain('Changed headline');
    expect(
      await actions.page.evaluate(() => document.querySelector('#reply')!.getAttribute('data-submitted'), undefined),
    ).toBeNull();
  }, 20_000);
});
