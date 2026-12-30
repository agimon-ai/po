/**
 * ElementLocatorService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Constructor injection; createBrowseRuntime wires the instances
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on element location)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import type { FrameLocator, Locator, Page } from 'playwright';
import { z } from 'zod';

import { DEFAULT_LOCATE_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS } from '../constants/timeouts.js';

interface SelectorShortcut {
  kind: 'text' | 'hasText';
  text: string;
  tagName?: string;
  exact: boolean;
}

function unquoteSelectorText(rawText: string): { text: string; exact: boolean } {
  const text = rawText.trim();
  const quote = text[0];
  if ((quote === '"' || quote === "'") && text.endsWith(quote)) {
    return { text: text.slice(1, -1), exact: true };
  }
  return { text, exact: false };
}

function parseSelectorShortcut(selector: string): SelectorShortcut | null {
  const trimmed = selector.trim();

  if (trimmed.startsWith('text=')) {
    const parsed = unquoteSelectorText(trimmed.slice('text='.length));
    return { kind: 'text', text: parsed.text, exact: parsed.exact };
  }

  const hasTextMatch = trimmed.match(/^([a-zA-Z][\w-]*)?:has-text\((.*)\)$/);
  if (hasTextMatch) {
    const parsed = unquoteSelectorText(hasTextMatch[2] ?? '');
    return {
      kind: 'hasText',
      tagName: hasTextMatch[1],
      text: parsed.text,
      exact: false,
    };
  }

  return null;
}

/**
 * Selector specification for locating elements.
 * Supports semantic selectors first, then CSS/XPath fallback.
 */
export interface ElementSelector {
  /** Accessibility snapshot UID reference */
  uid?: string;
  /** ARIA role (e.g., "button", "textbox") */
  role?: string;
  /** Accessible name used with the role selector */
  name?: string;
  /** Associated label text */
  label?: string;
  /** Placeholder text */
  placeholder?: string;
  /** data-testid value */
  testId?: string;
  /** Visible text content */
  text?: string;
  /** Exact-match flag for semantic text based selectors */
  exact?: boolean;
  /** CSS selector (e.g., "button.submit", "#login-form") */
  selector?: string;
  /** XPath expression (e.g., "//button[@type='submit']") */
  xpath?: string;
  /** Frame selector for iframe content (CSS or name) */
  frame?: string;
}

export const ElementSelectorSchema = z.object({
  uid: z.string().optional().describe('Accessibility snapshot UID reference'),
  role: z.string().optional().describe('ARIA role (e.g., "button", "textbox")'),
  name: z.string().optional().describe('Accessible name used with the role selector'),
  label: z.string().optional().describe('Associated label text'),
  placeholder: z.string().optional().describe('Placeholder text'),
  testId: z.string().optional().describe('data-testid value'),
  text: z.string().optional().describe('Visible text content'),
  exact: z.boolean().optional().default(false).describe('Use exact matching for semantic selectors'),
  selector: z.string().optional().describe('CSS selector'),
  xpath: z.string().optional().describe('XPath expression'),
  frame: z.string().optional().describe('Frame selector'),
});

export interface IElementLocatorService {
  locate(page: Page, spec: ElementSelector): Promise<Locator>;
  locateAll(page: Page, spec: ElementSelector): Promise<Locator>;
  waitForElement(page: Page, spec: ElementSelector, options?: WaitOptions): Promise<Locator>;
}

export interface WaitOptions {
  timeout?: number;
  state?: 'attached' | 'detached' | 'visible' | 'hidden';
}

export class ElementLocatorService implements IElementLocatorService {
  /**
   * Locates a single element on the page using the provided selector specification.
   * Throws if no selector is provided or element is not found.
   *
   * @param page - The Playwright page to search in.
   * @param spec - The selector specification.
   * @returns A Locator for the matched element.
   */
  async locate(page: Page, spec: ElementSelector): Promise<Locator> {
    const context = await this.getFrameContext(page, spec.frame);
    const locator = this.buildLocator(context, spec);

    // Wait briefly for late-rendering elements instead of failing on the first empty count.
    const first = locator.first();
    try {
      await first.waitFor({ state: 'attached', timeout: DEFAULT_LOCATE_TIMEOUT_MS });
    } catch {
      throw new Error(`Element not found: ${this.describeSelector(spec)}`);
    }

    return first;
  }

  /**
   * Returns a locator for all matching elements.
   *
   * @param page - The Playwright page to search in.
   * @param spec - The selector specification.
   * @returns A Locator for all matched elements.
   */
  async locateAll(page: Page, spec: ElementSelector): Promise<Locator> {
    const context = await this.getFrameContext(page, spec.frame);
    return this.buildLocator(context, spec);
  }

  /**
   * Waits for an element to appear and returns its locator.
   *
   * @param page - The Playwright page to search in.
   * @param spec - The selector specification.
   * @param options - Wait options (timeout, state).
   * @returns A Locator for the matched element.
   */
  async waitForElement(page: Page, spec: ElementSelector, options: WaitOptions = {}): Promise<Locator> {
    const context = await this.getFrameContext(page, spec.frame);
    const locator = this.buildLocator(context, spec);

    await locator.waitFor({
      timeout: options.timeout ?? DEFAULT_TOOL_TIMEOUT_MS,
      state: options.state ?? 'visible',
    });

    return locator.first();
  }

  /**
   * Gets the appropriate frame context for element location.
   */
  private async getFrameContext(page: Page, frameSelector?: string): Promise<Page | ReturnType<Page['frameLocator']>> {
    if (!frameSelector) {
      return page;
    }
    return page.frameLocator(frameSelector);
  }

  /**
   * Builds a Playwright locator from the selector specification.
   */
  private buildLocator(context: Page | FrameLocator, spec: ElementSelector): Locator {
    const exact = spec.exact ?? false;

    if (spec.uid) {
      return context.locator(
        `[data-pw-proxy="${spec.uid}"], [data-browse-tool-uid="${spec.uid}"], [data-uid="${spec.uid}"]`,
      );
    }

    if (spec.role) {
      const role = spec.role as Parameters<Page['getByRole']>[0];
      return spec.name ? context.getByRole(role, { name: spec.name, exact }) : context.getByRole(role);
    }

    if (spec.label) {
      return context.getByLabel(spec.label, { exact });
    }

    if (spec.placeholder) {
      return context.getByPlaceholder(spec.placeholder, { exact });
    }

    if (spec.testId) {
      return context.getByTestId(spec.testId);
    }

    if (spec.text) {
      return context.getByText(spec.text, { exact });
    }

    if (spec.selector) {
      if (spec.selector.trim().startsWith('uid=')) {
        throw new Error(
          `UID selectors must use the uid field, for example {"uid":"${spec.selector.trim().slice(4)}"}. Snapshot UIDs are temporary, so take a new snapshot before retrying if it no longer resolves.`,
        );
      }
      const shortcut = parseSelectorShortcut(spec.selector);
      if (shortcut?.kind === 'text') {
        return context.getByText(shortcut.text, { exact: shortcut.exact });
      }
      if (shortcut?.kind === 'hasText') {
        return context.locator(shortcut.tagName ?? '*').filter({ hasText: shortcut.text });
      }
      return context.locator(spec.selector);
    }

    if (spec.xpath) {
      return context.locator(`xpath=${spec.xpath}`);
    }

    throw new Error('No selector provided. Specify one of: uid, role, label, placeholder, text, selector, or xpath.');
  }

  /**
   * Creates a human-readable description of the selector for error messages.
   */
  private describeSelector(spec: ElementSelector): string {
    const parts: string[] = [];

    if (spec.uid) parts.push(`uid="${spec.uid}"`);
    if (spec.role) parts.push(`role="${spec.role}"`);
    if (spec.name) parts.push(`name="${spec.name}"`);
    if (spec.label) parts.push(`label="${spec.label}"`);
    if (spec.placeholder) parts.push(`placeholder="${spec.placeholder}"`);
    if (spec.testId) parts.push(`testId="${spec.testId}"`);
    if (spec.text) parts.push(`text="${spec.text}"`);
    if (spec.exact) parts.push('exact=true');
    if (spec.selector) parts.push(`selector="${spec.selector}"`);
    if (spec.xpath) parts.push(`xpath="${spec.xpath}"`);
    if (spec.frame) parts.push(`frame="${spec.frame}"`);

    return parts.length > 0 ? parts.join(', ') : 'empty selector';
  }
}
