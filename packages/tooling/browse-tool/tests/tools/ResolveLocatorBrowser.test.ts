import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveLocatorCandidates } from '../../src/tools/ResolveLocatorTool.js';

const HTML = `<!doctype html><body>
  <label>Name <input id="name" class="field" placeholder="Your name"></label>
  <button id="go" class="field">Go</button>
  <p class="note">Hello</p>
</body>`;

let browser: Browser | undefined;
let page: Page;
let launchError: unknown;

beforeAll(async () => {
  try {
    browser = await chromium.launch({ headless: true });
    page = await (await browser.newContext()).newPage();
    await page.setContent(HTML);
  } catch (error) {
    launchError = error;
  }
}, 60_000);

afterAll(async () => {
  await browser?.close();
}, 30_000);

describe('resolveLocatorCandidates in a real page', () => {
  it('resolves an element named only by a CSS selector', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const result = await resolveLocatorCandidates(page, { selector: '#name' });
    expect(result.totalCandidates).toBe(1);
    expect(result.candidates[0]?.candidate).toMatchObject({ tagName: 'input', id: 'name' });
    expect(result.candidates[0]?.reasons).toContain('selector match');
  });

  it('returns every match of a CSS selector, and nothing for one that matches nothing', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    expect((await resolveLocatorCandidates(page, { selector: '.field' })).totalCandidates).toBe(2);
    expect((await resolveLocatorCandidates(page, { selector: '#absent' })).totalCandidates).toBe(0);
  });

  it('resolves an XPath-only selector and ignores a selector the page cannot parse', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const byXpath = await resolveLocatorCandidates(page, { xpath: '//button[@id="go"]' });
    expect(byXpath.candidates[0]?.candidate).toMatchObject({ tagName: 'button', id: 'go' });
    expect((await resolveLocatorCandidates(page, { selector: 'text=Hello' })).totalCandidates).toBe(0);
    expect((await resolveLocatorCandidates(page, { xpath: '//[' })).totalCandidates).toBe(0);
  });

  it('keeps ranking by meaning when a CSS selector is given alongside it', async (context) => {
    if (browser === undefined) return context.skip(String(launchError));
    const result = await resolveLocatorCandidates(page, { selector: '.field', label: 'Name' });
    expect(result.candidates[0]?.candidate.id).toBe('name');
    expect(result.candidates[0]?.reasons).toEqual(expect.arrayContaining(['selector match', 'exact label match']));
  });
});
