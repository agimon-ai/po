import { afterEach, describe, expect, it, vi } from 'vitest';

import { locateElement } from '../../src/extension/content/element-locator.js';

class FakeElement {
  readonly shadowRoot = null;
  readonly attributes = new Map<string, string>();

  constructor(
    public readonly tagName: string,
    public textContent: string | null = '',
  ) {}

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  querySelector(): Element | null {
    return null;
  }

  querySelectorAll(): Element[] {
    return [];
  }

  closest(): Element | null {
    return null;
  }
}

class FakeDocument {
  readonly querySelector = vi.fn((selector: string): Element | null => this.querySelectorAll(selector)[0] ?? null);

  constructor(private readonly elements: FakeElement[]) {}

  querySelectorAll(selector: string): Element[] {
    if (selector.includes(':has-text') || selector.includes('type=application/ld+json')) {
      throw new Error(`Failed to execute 'querySelectorAll' on 'Document': '${selector}' is not a valid selector.`);
    }
    if (selector === '*') {
      return this.elements as unknown as Element[];
    }
    return this.elements.filter(
      (element) => element.tagName.toLowerCase() === selector.toLowerCase(),
    ) as unknown as Element[];
  }

  getElementById(): Element | null {
    return null;
  }

  evaluate(): { singleNodeValue: Element | null } {
    return { singleNodeValue: null };
  }
}

function installFakeDom(elements: FakeElement[]): FakeDocument {
  const fakeDocument = new FakeDocument(elements);
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLImageElement', FakeElement);
  vi.stubGlobal('HTMLInputElement', FakeElement);
  vi.stubGlobal('HTMLLabelElement', FakeElement);
  vi.stubGlobal('HTMLSelectElement', FakeElement);
  vi.stubGlobal('HTMLTextAreaElement', FakeElement);
  vi.stubGlobal('XPathResult', { FIRST_ORDERED_NODE_TYPE: 9 });
  return fakeDocument;
}

describe('extension element locator selector shortcuts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves text selector shorthand without using raw querySelector', async () => {
    const button = new FakeElement('button', 'Save your product');
    const fakeDocument = installFakeDom([button]);

    const element = await locateElement({ selector: 'text="Save your product"' });

    expect(element).toBe(button);
    expect(fakeDocument.querySelector).not.toHaveBeenCalled();
  });

  it('resolves has-text selector shorthand without passing Playwright syntax to querySelector', async () => {
    const button = new FakeElement('button', 'Send request');
    const fakeDocument = installFakeDom([button]);

    const element = await locateElement({ selector: 'button:has-text("Send request")' });

    expect(element).toBe(button);
    expect(fakeDocument.querySelector).not.toHaveBeenCalled();
  });

  it('returns a targeted error for invalid raw CSS selectors', async () => {
    installFakeDom([]);

    await expect(locateElement({ selector: 'script[type=application/ld+json]' })).rejects.toThrow(
      'Unsupported CSS selector',
    );
  });
});
