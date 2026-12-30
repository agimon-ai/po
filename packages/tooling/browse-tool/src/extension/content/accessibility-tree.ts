/**
 * Accessibility Tree Builder
 *
 * Generates an accessibility snapshot of the page,
 * similar to Playwright's accessibility tree format.
 */

import { assignUid, clearUidMap } from './element-locator.js';

export interface AccessibilityNode {
  uid: string;
  role: string;
  name?: string;
  value?: string;
  description?: string;
  children?: AccessibilityNode[];
  focused?: boolean;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  selected?: boolean;
  expanded?: boolean;
  level?: number;
  pressed?: boolean | 'mixed';
}

export function buildAccessibilityTree(rootSelector?: string, peek = false): AccessibilityNode {
  if (!peek) clearUidMap();

  const rootElement = rootSelector ? (document.querySelector(rootSelector) ?? document.body) : document.body;
  const root = buildNode(rootElement as Element, peek ? () => '' : assignUid);
  return root || { uid: 'root', role: 'none', name: 'Empty page' };
}

function buildNode(element: Element, uidFor: (element: Element) => string): AccessibilityNode | null {
  // Skip hidden elements
  const style = getComputedStyle(element);
  if (style.display === 'none' || style.visibility === 'hidden') {
    return null;
  }

  const role = getRole(element);
  const name = getAccessibleName(element);
  const uid = uidFor(element);

  // Build children
  const children: AccessibilityNode[] = [];
  // Open shadow roots render as part of their host, as they do for assistive tech.
  for (const child of [...element.children, ...(element.shadowRoot?.children ?? [])]) {
    const childNode = buildNode(child, uidFor);
    if (childNode) {
      children.push(childNode);
    }
  }

  // Skip non-semantic containers with no accessible name
  if (role === 'none' && !name && children.length === 1) {
    return children[0];
  }

  const node: AccessibilityNode = {
    uid,
    role,
  };

  if (name) node.name = name;
  if (children.length > 0) node.children = children;

  // Add state properties
  addStateProperties(element, node);

  return node;
}

function getRole(element: Element): string {
  // Explicit ARIA role
  const ariaRole = element.getAttribute('role');
  if (ariaRole) return ariaRole;

  // Implicit roles based on tag name
  const tagName = element.tagName.toLowerCase();
  if (tagName === 'input') return getInputRole(element as HTMLInputElement);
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
    tbody: 'rowgroup',
    td: 'cell',
    textarea: 'textbox',
    th: 'columnheader',
    tr: 'row',
    ul: 'list',
  };

  return roleMap[tagName] || 'none';
}

function getInputRole(input: HTMLInputElement): string {
  const type = (input.type || 'text').toLowerCase();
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

function getAccessibleName(element: Element): string | undefined {
  // aria-label
  const ariaLabel = element.getAttribute('aria-label');
  if (ariaLabel) return ariaLabel;

  // aria-labelledby
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const labels = labelledBy
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent)
      .filter(Boolean)
      .join(' ');
    if (labels) return labels;
  }

  // For inputs, check associated label
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const id = element.id;
    if (id) {
      const label = document.querySelector(`label[for="${id}"]`);
      if (label?.textContent) return label.textContent.trim();
    }
  }

  // Text content for certain elements
  const tagName = element.tagName.toLowerCase();
  if (['button', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'label', 'option'].includes(tagName)) {
    const text = element.textContent?.trim();
    if (text && text.length < 100) return text;
  }

  // Alt text for images
  if (element instanceof HTMLImageElement && element.alt) {
    return element.alt;
  }

  // Placeholder for inputs
  if (element instanceof HTMLInputElement && element.placeholder) {
    return element.placeholder;
  }

  return undefined;
}

function addStateProperties(element: Element, node: AccessibilityNode): void {
  // Focus state
  if (document.activeElement === element) {
    node.focused = true;
  }

  // Disabled state
  if ((element as HTMLInputElement).disabled) {
    node.disabled = true;
  }

  // Checked state
  if (element instanceof HTMLInputElement) {
    if (element.type === 'checkbox' || element.type === 'radio') {
      node.checked = element.indeterminate ? 'mixed' : element.checked;
    }
  }

  // Selected state
  if (element instanceof HTMLOptionElement) {
    node.selected = element.selected;
  }

  // Expanded state
  const ariaExpanded = element.getAttribute('aria-expanded');
  if (ariaExpanded) {
    node.expanded = ariaExpanded === 'true';
  }

  // Heading level
  const headingMatch = element.tagName.match(/^H([1-6])$/);
  if (headingMatch) {
    node.level = Number.parseInt(headingMatch[1], 10);
  }

  // Pressed state
  const ariaPressed = element.getAttribute('aria-pressed');
  if (ariaPressed) {
    node.pressed = ariaPressed === 'mixed' ? 'mixed' : ariaPressed === 'true';
  }
}
