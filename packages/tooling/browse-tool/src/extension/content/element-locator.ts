/**
 * Element Locator - Strategies for finding elements in the DOM
 *
 * Supports multiple location strategies:
 * - CSS selector
 * - XPath
 * - Text content
 * - Accessibility UID (from snapshot)
 */

export interface ElementLocator {
  uid?: string;
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  exact?: boolean;
  selector?: string;
  xpath?: string;
  testId?: string;
}

const uidToElement = new Map<string, WeakRef<Element>>();
let uidCounter = 0;

interface SelectorShortcut {
  kind: 'text' | 'hasText';
  text: string;
  tagName?: string;
  exact: boolean;
}

export function assignUid(element: Element): string {
  const uid = `e${++uidCounter}`;
  uidToElement.set(uid, new WeakRef(element));
  return uid;
}

export function getElementByUid(uid: string): Element | null {
  const ref = uidToElement.get(uid);
  return ref?.deref() || null;
}

export function clearUidMap(): void {
  uidToElement.clear();
  uidCounter = 0;
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function matchesText(actual: string | null | undefined, expected: string, exact = false): boolean {
  const normalizedActual = normalizeText(actual);
  const normalizedExpected = normalizeText(expected);

  if (!normalizedActual || !normalizedExpected) {
    return false;
  }

  if (exact) {
    return normalizedActual === normalizedExpected;
  }

  return normalizedActual.toLowerCase().includes(normalizedExpected.toLowerCase());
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
      tagName: hasTextMatch[1]?.toLowerCase(),
      text: parsed.text,
      exact: false,
    };
  }

  return null;
}

function formatUnsupportedSelectorError(selector: string, error: unknown): Error {
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(
    `Unsupported CSS selector "${selector}": ${reason}. If you meant Playwright syntax, use text/name/role fields instead. Supported selector shortcuts are text=... and tag:has-text("...").`,
  );
}

function getAssociatedControl(label: HTMLLabelElement): Element | null {
  if (label.control) {
    return label.control;
  }

  const forAttr = label.getAttribute('for');
  if (forAttr) {
    const target = document.getElementById(forAttr);
    if (target) {
      return target;
    }
  }

  return label.querySelector('input,select,textarea,button');
}

// NOTE: getRole / getAccessibleName are importable by content-script code.
// For executeScript / page.evaluate callbacks, functions must be self-contained
// (no imports). Keep those copies in sync with the canonical versions here.

export function getAccessibleName(element: Element): string {
  const ariaLabel = element.getAttribute('aria-label');
  if (ariaLabel) {
    return normalizeText(ariaLabel);
  }

  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const labels = labelledBy
      .split(/\s+/)
      .map((id) => normalizeText(document.getElementById(id)?.textContent))
      .filter(Boolean);
    if (labels.length > 0) {
      return labels.join(' ');
    }
  }

  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  ) {
    if (element.id) {
      const label = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      if (label?.textContent) {
        return normalizeText(label.textContent);
      }
    }
    if ('placeholder' in element && element.placeholder) {
      return normalizeText(element.placeholder);
    }
  }

  const label = element.closest('label');
  if (label?.textContent) {
    return normalizeText(label.textContent);
  }

  if (element instanceof HTMLImageElement && element.alt) {
    return normalizeText(element.alt);
  }

  if (element.textContent) {
    return normalizeText(element.textContent);
  }

  return '';
}

export function getRole(element: Element): string {
  const ariaRole = element.getAttribute('role');
  if (ariaRole) {
    return ariaRole;
  }

  if (element instanceof HTMLInputElement) {
    const type = (element.type || 'text').toLowerCase();
    const inputRoles: Record<string, string> = {
      button: 'button',
      checkbox: 'checkbox',
      email: 'textbox',
      number: 'spinbutton',
      password: 'textbox',
      radio: 'radio',
      range: 'slider',
      search: 'searchbox',
      submit: 'button',
      tel: 'textbox',
      text: 'textbox',
      url: 'textbox',
    };
    return inputRoles[type] || 'textbox';
  }

  const tagName = element.tagName.toLowerCase();
  const roleMap: Record<string, string> = {
    a: element.hasAttribute('href') ? 'link' : 'none',
    article: 'article',
    aside: 'complementary',
    button: 'button',
    footer: 'contentinfo',
    form: 'form',
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    h4: 'heading',
    h5: 'heading',
    h6: 'heading',
    header: 'banner',
    img: 'img',
    li: 'listitem',
    main: 'main',
    nav: 'navigation',
    ol: 'list',
    option: 'option',
    progress: 'progressbar',
    section: element.hasAttribute('aria-label') ? 'region' : 'none',
    select: 'combobox',
    table: 'table',
    td: 'cell',
    textarea: 'textbox',
    th: 'columnheader',
    tr: 'row',
    ul: 'list',
  };

  return roleMap[tagName] || 'none';
}

function allElements(): Element[] {
  return Array.from(document.querySelectorAll('*'));
}

function findByRole(locator: ElementLocator): Element | null {
  if (!locator.role) {
    return null;
  }

  const candidates = allElements().filter((element) => getRole(element) === locator.role);
  if (!locator.name) {
    return candidates[0] ?? null;
  }

  return candidates.find((element) => matchesText(getAccessibleName(element), locator.name!, locator.exact)) ?? null;
}

function findByLabel(locator: ElementLocator): Element | null {
  if (!locator.label) {
    return null;
  }

  const labels = Array.from(document.querySelectorAll('label')).filter((label) =>
    matchesText(label.textContent, locator.label!, locator.exact),
  );

  for (const label of labels) {
    const control = getAssociatedControl(label as HTMLLabelElement);
    if (control) {
      return control;
    }
  }

  return labels[0] ?? null;
}

function findByPlaceholder(locator: ElementLocator): Element | null {
  if (!locator.placeholder) {
    return null;
  }

  return (
    allElements().find((element) => {
      const placeholder = element.getAttribute('placeholder');
      return matchesText(placeholder, locator.placeholder!, locator.exact);
    }) ?? null
  );
}

function findByText(locator: ElementLocator): Element | null {
  if (!locator.text) {
    return null;
  }

  const candidates = allElements().filter((element) => matchesText(element.textContent, locator.text!, locator.exact));
  if (candidates.length === 0) {
    return null;
  }

  for (const candidate of candidates) {
    if (candidate instanceof HTMLLabelElement) {
      const control = getAssociatedControl(candidate);
      if (control) {
        return control;
      }
    }
  }

  return candidates[0];
}

function findByTestId(locator: ElementLocator): Element | null {
  if (!locator.testId) {
    return null;
  }

  return document.querySelector(`[data-testid="${CSS.escape(locator.testId)}"]`);
}

function findBySelectorShortcut(shortcut: SelectorShortcut): Element | null {
  if (shortcut.kind === 'text') {
    return findByText({ text: shortcut.text, exact: shortcut.exact });
  }

  const elements = shortcut.tagName
    ? allElements().filter((element) => element.tagName.toLowerCase() === shortcut.tagName)
    : allElements();
  return elements.find((element) => matchesText(element.textContent, shortcut.text)) ?? null;
}

export async function locateElement(locator: ElementLocator): Promise<Element | null> {
  // Try UID first (most precise)
  if (locator.uid) {
    const element = getElementByUid(locator.uid);
    if (element) return element;
  }

  // Try semantic selectors before raw DOM selectors.
  const semanticMatches = [
    findByRole(locator),
    findByLabel(locator),
    findByPlaceholder(locator),
    findByText(locator),
    findByTestId(locator),
  ];
  for (const element of semanticMatches) {
    if (element) {
      return element;
    }
  }

  // Try CSS selector
  if (locator.selector) {
    if (locator.selector.trim().startsWith('uid=')) {
      throw new Error(
        `UID selectors must use the uid field, for example {"uid":"${locator.selector.trim().slice(4)}"}. Snapshot UIDs are temporary, so take a new snapshot before retrying if it no longer resolves.`,
      );
    }
    const shortcut = parseSelectorShortcut(locator.selector);
    if (shortcut) {
      const element = findBySelectorShortcut(shortcut);
      if (element) return element;
    } else {
      try {
        const element = document.querySelector(locator.selector);
        if (element) return element;
      } catch (error) {
        throw formatUnsupportedSelectorError(locator.selector, error);
      }
    }
  }

  // Try XPath
  if (locator.xpath) {
    const result = document.evaluate(locator.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
    if (result.singleNodeValue instanceof Element) {
      return result.singleNodeValue;
    }
  }

  // Try explicit accessible name lookup if a name is provided without role.
  if (locator.name) {
    const element = allElements().find((candidate) =>
      matchesText(getAccessibleName(candidate), locator.name!, locator.exact),
    );
    if (element) {
      return element;
    }
  }

  return null;
}
