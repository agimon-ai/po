import { Effect } from 'effect';
/**
 * LocatorProxy
 *
 * DESIGN PATTERNS:
 * - Proxy pattern for Playwright Locator API compatibility
 * - Builder pattern for chainable locator steps
 * - Adapter pattern to bridge DOM evaluation and MCP browser tools
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Match Playwright Locator interface methods
 * - Route actions through ExtensionPageProxy
 *
 * AVOID:
 * - Blocking operations
 * - Missing error handling
 * - Mutating locator steps (always return new instances)
 */

import type { IExtensionPageProxy } from './ExtensionPageProxy.js';

/**
 * Brand symbol for identifying LocatorProxy instances in expect()
 */
export const LOCATOR_PROXY_BRAND = Symbol.for('__locatorProxyBrand__');

/**
 * A single step in the locator chain
 */
export type LocatorStep =
  | { type: 'role'; role: string; options?: { name?: string | RegExp; exact?: boolean } }
  | { type: 'text'; text: string | RegExp; options?: { exact?: boolean } }
  | { type: 'label'; text: string | RegExp; options?: { exact?: boolean } }
  | { type: 'placeholder'; text: string | RegExp; options?: { exact?: boolean } }
  | { type: 'testId'; testId: string }
  | { type: 'css'; selector: string }
  | { type: 'filter'; options: { hasText?: string | RegExp; has?: LocatorProxy } }
  | { type: 'first' }
  | { type: 'nth'; index: number };

/**
 * Action types that buildResolveScript can execute
 */
type ResolveAction = 'mark' | 'isVisible' | 'getProperty' | 'textContent' | 'count' | 'innerText' | 'inputValue';

/**
 * Chainable locator proxy that mimics Playwright's Locator API.
 * Accumulates locator steps and resolves them in-page at action time.
 */
export class LocatorProxy {
  readonly [LOCATOR_PROXY_BRAND] = true;

  constructor(
    private readonly page: IExtensionPageProxy,
    private readonly steps: LocatorStep[],
  ) {}

  // ── Chaining methods ──────────────────────────────────────────────

  getByRole(role: string, options?: { name?: string | RegExp; exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'role', role, options }]);
  }

  getByText(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'text', text, options }]);
  }

  getByLabel(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'label', text, options }]);
  }

  getByPlaceholder(text: string | RegExp, options?: { exact?: boolean }): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'placeholder', text, options }]);
  }

  getByTestId(testId: string): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'testId', testId }]);
  }

  locator(selector: string): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'css', selector }]);
  }

  filter(options: { hasText?: string | RegExp; has?: LocatorProxy }): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'filter', options }]);
  }

  first(): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'first' }]);
  }

  last(): LocatorProxy {
    return this.nth(-1);
  }

  nth(index: number): LocatorProxy {
    return new LocatorProxy(this.page, [...this.steps, { type: 'nth', index }]);
  }

  // ── Action methods ────────────────────────────────────────────────

  /** Marks the element this locator resolves to now and returns a CSS selector for it, as the actions below do. */
  resolveSelector(timeout?: number): Promise<string> {
    return this.resolveAndMark(timeout);
  }
  async click(options?: { timeout?: number }): Promise<void> {
    const selector = await this.resolveAndMark(options?.timeout);
    await this.page.click(selector);
  }

  async fill(value: string, options?: { timeout?: number }): Promise<void> {
    const selector = await this.resolveAndMark(options?.timeout);
    await this.page.fill(selector, value);
  }

  async type(text: string, options?: { delay?: number; timeout?: number }): Promise<void> {
    const selector = await this.resolveAndMark(options?.timeout);
    await this.page.type(selector, text, { delay: options?.delay });
  }

  async press(key: string): Promise<void> {
    const selector = await this.resolveAndMark();
    await this.page.click(selector);
    await this.page.press(key);
  }

  async hover(options?: { timeout?: number }): Promise<void> {
    const selector = await this.resolveAndMark(options?.timeout);
    await this.page.hover(selector);
  }

  async selectOption(values: string | string[]): Promise<void> {
    const selector = await this.resolveAndMark();
    await this.page.selectOption(selector, values);
  }

  async check(): Promise<void> {
    const selector = await this.resolveAndMark();
    await this.page.click(selector);
  }

  async uncheck(): Promise<void> {
    const selector = await this.resolveAndMark();
    await this.page.click(selector);
  }

  async isVisible(): Promise<boolean> {
    const script = this.buildResolveScript('isVisible');
    const result = await this.page.evaluate<boolean>(script);
    return result ?? false;
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
  }

  async isEnabled(): Promise<boolean> {
    const disabled = await this.evaluateProperty('disabled');
    return !disabled;
  }

  async isDisabled(): Promise<boolean> {
    const disabled = await this.evaluateProperty('disabled');
    return !!disabled;
  }

  async isChecked(): Promise<boolean> {
    const checked = await this.evaluateProperty('checked');
    return !!checked;
  }

  // ── Helper / query methods ────────────────────────────────────────

  async evaluateProperty(prop: string): Promise<unknown> {
    const script = this.buildResolveScript('getProperty', prop);
    return this.page.evaluate<unknown>(script);
  }

  async textContent(): Promise<string | null> {
    const script = this.buildResolveScript('textContent');
    return this.page.evaluate<string | null>(script);
  }

  async innerText(): Promise<string> {
    const script = this.buildResolveScript('innerText');
    const result = await this.page.evaluate<string>(script);
    return result ?? '';
  }

  async inputValue(): Promise<string> {
    const script = this.buildResolveScript('inputValue');
    const result = await this.page.evaluate<string>(script);
    return result ?? '';
  }

  async count(): Promise<number> {
    const script = this.buildResolveScript('count');
    const result = await this.page.evaluate<number>(script);
    return result ?? 0;
  }

  async waitFor(options?: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 5000;
    const state = options?.state ?? 'visible';
    const start = Date.now();
    const pollInterval = 100;

    while (Date.now() - start < timeout) {
      if (state === 'visible' && (await this.isVisible())) return;
      if (state === 'hidden' && !(await this.isVisible())) return;
      if (state === 'attached' && (await this.count()) > 0) return;
      if (state === 'detached' && (await this.count()) === 0) return;
      await Effect.runPromise(Effect.sleep(pollInterval));
    }

    throw new Error(`Locator waitFor("${state}") timed out after ${timeout}ms`);
  }

  // ── Internal ──────────────────────────────────────────────────────

  /**
   * Resolves the locator chain in the page, marks the target element
   * with a data-pw-proxy attribute, and returns the CSS selector.
   */
  private async resolveAndMark(timeout?: number): Promise<string> {
    const effectiveTimeout = timeout ?? 5000;
    const start = Date.now();
    const pollInterval = 100;
    const markId = `pw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    while (Date.now() - start < effectiveTimeout) {
      const script = this.buildResolveScript('mark', markId);
      const found = await this.page.evaluate<boolean>(script);
      if (found) {
        return `[data-pw-proxy="${markId}"]`;
      }
      await Effect.runPromise(Effect.sleep(pollInterval));
    }

    throw new Error(`Locator could not resolve element within ${effectiveTimeout}ms. Steps: ${this.describeSteps()}`);
  }

  /**
   * Human-readable description of the locator chain for error messages.
   */
  private describeSteps(): string {
    return this.steps
      .map((step) => {
        switch (step.type) {
          case 'role':
            return `getByRole("${step.role}"${step.options?.name ? `, { name: "${String(step.options.name)}" }` : ''})`;
          case 'text':
            return `getByText("${String(step.text)}")`;
          case 'label':
            return `getByLabel("${String(step.text)}")`;
          case 'placeholder':
            return `getByPlaceholder("${String(step.text)}")`;
          case 'testId':
            return `getByTestId("${step.testId}")`;
          case 'css':
            return `locator("${step.selector}")`;
          case 'filter':
            return 'filter(...)';
          case 'first':
            return 'first()';
          case 'nth':
            return `nth(${step.index})`;
        }
      })
      .join('.');
  }

  /**
   * Serializes locator steps to JSON-safe format, converting RegExp
   * instances to { __regex__, flags } objects.
   */
  private serializeSteps(): unknown[] {
    return this.steps.map((step) => {
      if (step.type === 'text' || step.type === 'label' || step.type === 'placeholder') {
        return {
          ...step,
          text: step.text instanceof RegExp ? { __regex__: step.text.source, flags: step.text.flags } : step.text,
        };
      }
      if (step.type === 'role' && step.options?.name instanceof RegExp) {
        return {
          ...step,
          options: {
            ...step.options,
            name: { __regex__: step.options.name.source, flags: step.options.name.flags },
          },
        };
      }
      if (step.type === 'filter') {
        const filterOpts: Record<string, unknown> = {};
        if (step.options.hasText) {
          filterOpts.hasText =
            step.options.hasText instanceof RegExp
              ? { __regex__: step.options.hasText.source, flags: step.options.hasText.flags }
              : step.options.hasText;
        }
        if (step.options.has) {
          filterOpts.hasSteps = (step.options.has as LocatorProxy).serializeSteps();
        }
        return { type: 'filter', options: filterOpts };
      }
      return step;
    });
  }

  /**
   * Builds a self-contained JavaScript script that runs in the page context.
   * Resolves the locator step chain using DOM APIs and returns the result
   * based on the requested action.
   */
  private buildResolveScript(action: ResolveAction, extra?: string): string {
    const stepsJson = JSON.stringify(this.serializeSteps());

    return `(function() {
  var steps = ${stepsJson};
  var action = "${action}";
  var extra = ${extra !== undefined ? JSON.stringify(extra) : 'null'};

  function toRegex(v) {
    if (v && typeof v === 'object' && v.__regex__) return new RegExp(v.__regex__, v.flags || '');
    return null;
  }

  function matchText(actual, expected, exact) {
    if (!actual) return false;
    var regex = toRegex(expected);
    if (regex) return regex.test(actual);
    if (exact) return actual === expected;
    return actual.toLowerCase().indexOf(expected.toLowerCase()) !== -1;
  }

  var ROLE_MAP = {
    heading: 'h1,h2,h3,h4,h5,h6,[role="heading"]',
    link: 'a[href],[role="link"]',
    button: 'button,input[type="button"],input[type="submit"],input[type="reset"],[role="button"]',
    textbox: 'input:not([type]),input[type="text"],input[type="email"],input[type="password"],input[type="search"],input[type="tel"],input[type="url"],input[type="number"],textarea,[role="textbox"]',
    checkbox: 'input[type="checkbox"],[role="checkbox"]',
    radio: 'input[type="radio"],[role="radio"]',
    combobox: 'select,[role="combobox"],[role="listbox"]',
    navigation: 'nav,[role="navigation"]',
    main: 'main,[role="main"]',
    banner: 'header,[role="banner"]',
    contentinfo: 'footer,[role="contentinfo"]',
    region: 'section[aria-label],section[aria-labelledby],[role="region"]',
    list: 'ul,ol,[role="list"]',
    listitem: 'li,[role="listitem"]',
    img: 'img,[role="img"]',
    dialog: 'dialog,[role="dialog"],[role="alertdialog"]',
    tab: '[role="tab"]',
    tablist: '[role="tablist"]',
    tabpanel: '[role="tabpanel"]',
    cell: 'td,[role="cell"]',
    row: 'tr,[role="row"]',
    table: 'table,[role="table"],[role="grid"]',
    menuitem: '[role="menuitem"]',
    menu: '[role="menu"],[role="menubar"]',
    switch: '[role="switch"]',
    alert: '[role="alert"]',
    status: '[role="status"]',
    progressbar: 'progress,[role="progressbar"]',
    spinbutton: 'input[type="number"],[role="spinbutton"]',
    slider: 'input[type="range"],[role="slider"]',
    separator: 'hr,[role="separator"]',
    tooltip: '[role="tooltip"]',
    tree: '[role="tree"]',
    treeitem: '[role="treeitem"]',
    group: 'fieldset,[role="group"]',
    article: 'article,[role="article"]',
    complementary: 'aside,[role="complementary"]',
    form: 'form,[role="form"]',
    search: '[role="search"]'
  };

  function getAccessibleName(el) {
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
    var labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      var labelEl = document.getElementById(labelledBy);
      if (labelEl) return labelEl.textContent.trim();
    }
    if (el.id) {
      var labels = document.querySelectorAll('label[for="' + el.id + '"]');
      if (labels.length > 0) return labels[0].textContent.trim();
    }
    var parentLabel = el.closest('label');
    if (parentLabel) {
      var clone = parentLabel.cloneNode(true);
      var inputs = clone.querySelectorAll('input,select,textarea');
      inputs.forEach(function(inp) { inp.remove(); });
      var t = clone.textContent.trim();
      if (t) return t;
    }
    if (el.placeholder) return el.placeholder;
    if (el.title) return el.title;
    if (el.alt) return el.alt;
    return (el.textContent || '').trim();
  }

  function resolveSteps(candidates, stepsToResolve) {
    for (var i = 0; i < stepsToResolve.length; i++) {
      var step = stepsToResolve[i];

      if (step.type === 'role') {
        var sel = ROLE_MAP[step.role] || '[role="' + step.role + '"]';
        var matching = [];
        for (var c = 0; c < candidates.length; c++) {
          var children = candidates[c].querySelectorAll(sel);
          for (var j = 0; j < children.length; j++) matching.push(children[j]);
          if (candidates[c].matches && candidates[c].matches(sel)) matching.push(candidates[c]);
        }
        if (step.options && step.options.name != null) {
          var name = step.options.name;
          var exact = step.options.exact || false;
          matching = matching.filter(function(el) {
            return matchText(getAccessibleName(el), name, exact);
          });
        }
        candidates = matching;

      } else if (step.type === 'text') {
        var textFiltered = [];
        for (var ci = 0; ci < candidates.length; ci++) {
          var allEls = candidates[ci].querySelectorAll('*');
          for (var ji = 0; ji < allEls.length; ji++) {
            if (matchText(allEls[ji].textContent, step.text, step.options && step.options.exact)) {
              textFiltered.push(allEls[ji]);
            }
          }
          if (matchText(candidates[ci].textContent, step.text, step.options && step.options.exact)) {
            textFiltered.push(candidates[ci]);
          }
        }
        candidates = textFiltered;

      } else if (step.type === 'label') {
        var labeled = [];
        var allLabels = document.querySelectorAll('label');
        for (var li = 0; li < allLabels.length; li++) {
          var labelText = allLabels[li].textContent.trim();
          if (matchText(labelText, step.text, step.options && step.options.exact)) {
            var forAttr = allLabels[li].getAttribute('for');
            if (forAttr) {
              var target = document.getElementById(forAttr);
              if (target) labeled.push(target);
            }
            var inner = allLabels[li].querySelectorAll('input,select,textarea');
            for (var ki = 0; ki < inner.length; ki++) labeled.push(inner[ki]);
          }
        }
        var byAria = document.querySelectorAll('[aria-label]');
        for (var ai = 0; ai < byAria.length; ai++) {
          if (matchText(byAria[ai].getAttribute('aria-label'), step.text, step.options && step.options.exact)) {
            labeled.push(byAria[ai]);
          }
        }
        candidates = labeled;

      } else if (step.type === 'placeholder') {
        var phMatches = [];
        for (var pi = 0; pi < candidates.length; pi++) {
          var phInputs = candidates[pi].querySelectorAll('[placeholder]');
          for (var pj = 0; pj < phInputs.length; pj++) {
            if (matchText(phInputs[pj].placeholder, step.text, step.options && step.options.exact)) {
              phMatches.push(phInputs[pj]);
            }
          }
          if (candidates[pi].placeholder && matchText(candidates[pi].placeholder, step.text, step.options && step.options.exact)) {
            phMatches.push(candidates[pi]);
          }
        }
        candidates = phMatches;

      } else if (step.type === 'testId') {
        var tidMatches = [];
        for (var ti = 0; ti < candidates.length; ti++) {
          var tidFound = candidates[ti].querySelectorAll('[data-testid="' + step.testId + '"]');
          for (var tj = 0; tj < tidFound.length; tj++) tidMatches.push(tidFound[tj]);
          if (candidates[ti].getAttribute && candidates[ti].getAttribute('data-testid') === step.testId) {
            tidMatches.push(candidates[ti]);
          }
        }
        candidates = tidMatches;

      } else if (step.type === 'css') {
        var cssMatches = [];
        for (var si = 0; si < candidates.length; si++) {
          var cssFound = candidates[si].querySelectorAll(step.selector);
          for (var sj = 0; sj < cssFound.length; sj++) cssMatches.push(cssFound[sj]);
        }
        candidates = cssMatches;

      } else if (step.type === 'filter') {
        if (step.options.hasText) {
          candidates = candidates.filter(function(el) {
            return matchText(el.textContent, step.options.hasText, false);
          });
        }
        if (step.options.hasSteps) {
          candidates = candidates.filter(function(el) {
            var sub = resolveSteps([el], step.options.hasSteps);
            return sub.length > 0;
          });
        }

      } else if (step.type === 'first') {
        candidates = candidates.length > 0 ? [candidates[0]] : [];

      } else if (step.type === 'nth') {
        var idx = step.index;
        if (idx < 0) idx = candidates.length + idx;
        candidates = (idx >= 0 && idx < candidates.length) ? [candidates[idx]] : [];
      }

      candidates = candidates.filter(function(el, elIdx, arr) {
        return arr.indexOf(el) === elIdx;
      });
    }
    return candidates;
  }

  var candidates = resolveSteps([document], steps);

  if (action === 'count') return candidates.length;

  if (action === 'isVisible') {
    if (candidates.length === 0) return false;
    var el = candidates[0];
    var rect = el.getBoundingClientRect();
    var style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  if (candidates.length === 0) {
    if (action === 'textContent') return null;
    if (action === 'innerText') return '';
    if (action === 'inputValue') return '';
    if (action === 'getProperty') return null;
    return false;
  }

  var target = candidates[0];

  if (action === 'mark') {
    target.setAttribute('data-pw-proxy', extra);
    return true;
  }

  if (action === 'getProperty') {
    return target[extra];
  }

  if (action === 'textContent') {
    return target.textContent;
  }

  if (action === 'innerText') {
    return target.innerText || target.textContent || '';
  }

  if (action === 'inputValue') {
    return target.value || '';
  }

  return null;
})()`;
  }
}
