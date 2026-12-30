import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { IElementLocatorService } from '../../src/services/ElementLocatorService.js';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry.js';
import {
  bindSensitiveInputAsyncContext,
  isCaptureSuppressed,
  markTracing,
  runWithSensitiveInput,
  type SensitiveInputPolicy,
} from '../../src/services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { FillTool } from '../../src/tools/FillTool.js';
import { TypeTool } from '../../src/tools/TypeTool.js';

bindSensitiveInputAsyncContext(nodeAsyncContext());

const LOGIN = 'https://login.example.test';
const FOREIGN = 'https://foreign.example.test';
const SECRET = 'correct-horse-battery';
const HTML = '<!doctype html><body><input id="user"><input id="pass" type="password"></body>';

let browser: Browser | undefined;
let launchError: unknown;
let context: BrowserContext;
let page: Page;
let pageId = 0;

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    launchError = error;
  }
});

afterAll(async () => {
  await browser?.close();
});

function policy(overrides: Partial<SensitiveInputPolicy> = {}): SensitiveInputPolicy {
  return {
    allowedOrigins: [LOGIN],
    generation: 1,
    currentGeneration: () => 1,
    signal: new AbortController().signal,
    resolveSecret: vi.fn(async () => SECRET),
    readEnv: (name) => (name === 'LOGIN_USER' ? 'ada' : undefined),
    onResolved: vi.fn(),
    ...overrides,
  };
}

async function openAt(origin: string): Promise<PageEntry> {
  context = await browser!.newContext();
  await context.route('https://**/*', (route) => route.fulfill({ contentType: 'text/html', body: HTML }));
  page = await context.newPage();
  await page.goto(`${origin}/login`);
  pageId += 1;
  return { id: `page-${pageId}`, browserId: 'browser-1', mode: 'playwright', page, context } as unknown as PageEntry;
}

function tools(entry: PageEntry, execute?: ToolExecutor['execute']) {
  const registry = { get: (id: string) => (id === entry.id ? entry : undefined) } as unknown as IPageRegistry;
  const browserService = { getBrowser: () => undefined } as unknown as IBrowserService;
  const executor = {
    execute: execute ?? ((_tool: string, _page: string, _args: unknown, run: () => Promise<unknown>) => run()),
  } as unknown as ToolExecutor;
  const locator = {
    locate: async (target: Page, selector: { selector?: string }) => target.locator(selector.selector!),
  } as unknown as IElementLocatorService;
  return {
    fill: new FillTool(registry, browserService, executor, locator),
    type: new TypeTool(registry, browserService, executor, locator),
  };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? '').join('\n');
}

describe('profile-bound login (real chromium)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await context?.close().catch(() => undefined);
  });

  it.for([
    { syntax: 'legacy', env: '${env.LOGIN_USER}', secret: '${secret.PASSWORD}' },
    { syntax: 'Liquid', env: '{{ env.LOGIN_USER }}', secret: '{{ secrets.PASSWORD }}' },
  ])(
    'fills $syntax env and secret templates for an allowed origin without returning the value',
    async ({ env, secret }, testContext) => {
      if (browser === undefined) return testContext.skip(String(launchError));
      // Arrange
      const entry = await openAt(LOGIN);
      const { fill } = tools(entry);
      const active = policy();

      // Act
      const user = await runWithSensitiveInput(active, () =>
        fill.execute({ pageId: entry.id, selector: '#user', value: env }),
      );
      const pass = await runWithSensitiveInput(active, () =>
        fill.execute({ pageId: entry.id, selector: '#pass', value: secret }),
      );

      // Assert
      expect(user.isError).toBeFalsy();
      expect(pass.isError).toBeFalsy();
      expect(await page.inputValue('#user')).toBe('ada');
      expect(await page.inputValue('#pass')).toBe(SECRET);
      expect(text(pass)).not.toContain(SECRET);
      expect(text(pass)).not.toContain('PASSWORD');
      expect(active.resolveSecret).toHaveBeenCalledWith('PASSWORD', LOGIN, active.signal);
      expect(active.onResolved).toHaveBeenCalledWith(SECRET);
      expect(isCaptureSuppressed(entry.id)).toBe(true);
    },
  );

  it.for([
    { name: 'legacy secret', input: '${secret.PASSWORD}', expected: SECRET },
    { name: 'Liquid secret', input: '{{ secrets.PASSWORD }}', expected: SECRET },
    { name: 'Liquid env-only', input: '{{ env.LOGIN_USER }}', expected: 'ada' },
    {
      name: 'mixed Liquid env/secret',
      input: '{{ env.LOGIN_USER }}:{{ secrets.PASSWORD }}',
      expected: `ada:${SECRET}`,
    },
  ])('types $name through browser_type without returning the value', async ({ input, expected }, testContext) => {
    if (browser === undefined) return testContext.skip(String(launchError));
    // Arrange
    const entry = await openAt(LOGIN);
    const { type } = tools(entry);
    const active = policy({ allowedOrigins: expected === 'ada' ? [] : [LOGIN] });

    // Act
    const result = await runWithSensitiveInput(active, () =>
      type.execute({ pageId: entry.id, selector: '#pass', text: input }),
    );

    // Assert
    expect(result.isError).toBeFalsy();
    expect(await page.inputValue('#pass')).toBe(expected);
    if (expected === 'ada') expect(active.resolveSecret).not.toHaveBeenCalled();
    else expect(active.resolveSecret).toHaveBeenCalledWith('PASSWORD', LOGIN, active.signal);
    expect(text(result)).not.toContain(SECRET);
  });

  it.each(['fill', 'type'] as const)(
    'resolves Liquid through browser_%s extension transport without returning the value',
    async (method) => {
      const entry = { id: `extension-${method}`, browserId: 'browser-1', mode: 'extension' } as PageEntry;
      const execute = vi.fn<ToolExecutor['execute']>(async (_tool, _page, args) => {
        if (args.sensitive === 'probe') return { content: [{ type: 'text', text: JSON.stringify({ origin: LOGIN }) }] };
        expect(args.expectedOrigin).toBe(LOGIN);
        expect(args[method === 'fill' ? 'value' : 'text']).toBe(SECRET);
        return { content: [{ type: 'text', text: SECRET }] };
      });
      const { fill, type } = tools(entry, execute);
      const active = policy();
      const result = await runWithSensitiveInput(active, () =>
        method === 'fill'
          ? fill.execute({ pageId: entry.id, selector: '#pass', value: '{{ secrets.PASSWORD }}' })
          : type.execute({ pageId: entry.id, selector: '#pass', text: '{{ secrets.PASSWORD }}' }),
      );
      expect(result.isError).toBeFalsy();
      expect(execute).toHaveBeenCalledTimes(2);
      expect(active.resolveSecret).toHaveBeenCalledWith('PASSWORD', LOGIN, active.signal);
      expect(text(result)).not.toContain(SECRET);
      expect(isCaptureSuppressed(entry.id)).toBe(true);
    },
  );

  it('refuses a secret for a frame origin outside the profile allow list', async (testContext) => {
    if (browser === undefined) return testContext.skip(String(launchError));
    // Arrange
    const entry = await openAt(FOREIGN);
    const { fill } = tools(entry);
    const active = policy();

    // Act
    const result = await runWithSensitiveInput(active, () =>
      fill.execute({ pageId: entry.id, selector: '#pass', value: '${secret.PASSWORD}' }),
    );

    // Assert
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Sensitive input origin is not authorized');
    expect(active.resolveSecret).not.toHaveBeenCalled();
    expect(await page.inputValue('#pass')).toBe('');
  });

  it('refuses templates outside a profile-bound session', async (testContext) => {
    if (browser === undefined) return testContext.skip(String(launchError));
    // Arrange
    const entry = await openAt(LOGIN);
    const { fill } = tools(entry);

    // Act
    const result = await fill.execute({ pageId: entry.id, selector: '#pass', value: '${secret.PASSWORD}' });

    // Assert
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Input templates require a profile-bound browser session');
    expect(await page.inputValue('#pass')).toBe('');
  });

  it('refuses while a trace is recording the context', async (testContext) => {
    if (browser === undefined) return testContext.skip(String(launchError));
    // Arrange
    const entry = await openAt(LOGIN);
    const { fill } = tools(entry);
    markTracing(context, true);

    // Act
    const result = await runWithSensitiveInput(policy(), () =>
      fill.execute({ pageId: entry.id, selector: '#pass', value: '${secret.PASSWORD}' }),
    );

    // Assert
    expect(text(result)).toBe('Stop tracing and recording before sensitive input');
    expect(await page.inputValue('#pass')).toBe('');
    markTracing(context, false);
  });

  it('keeps plain fills unchanged', async (testContext) => {
    if (browser === undefined) return testContext.skip(String(launchError));
    // Arrange
    const entry = await openAt(LOGIN);
    const { fill } = tools(entry);

    // Act
    const result = await fill.execute({ pageId: entry.id, selector: '#user', value: 'plain' });

    // Assert
    expect(result.isError).toBeFalsy();
    expect(await page.inputValue('#user')).toBe('plain');
    expect(isCaptureSuppressed(entry.id)).toBe(false);
  });
});
