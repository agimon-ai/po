import { Effect } from 'effect';
/**
 * Content Script - DOM Interaction Layer
 *
 * Runs in the context of web pages and provides DOM manipulation
 * capabilities for browser automation tools.
 *
 * Built as a standalone classic script, including any dependencies shared with the worker.
 */

import { buildAccessibilityTree } from './accessibility-tree.js';
import { parseClickPosition, resolveClickPoint } from './click-point.js';
import { type ElementLocator, getAccessibleName, getRole, locateElement } from './element-locator.js';
import { formFieldFacts } from './form-field-facts.js';
import { installStealthOverrides } from './stealth.js';

installStealthOverrides();

/**
 * Content action constants - inlined to avoid shared module imports
 */
const ContentAction = {
  CLICK: 'click',
  FILL: 'fill',
  TYPE: 'type',
  GET_SNAPSHOT: 'getSnapshot',
  EVALUATE_SCRIPT: 'evaluateScript',
  GET_ELEMENT_INFO: 'getElementInfo',
  GET_LOCATOR_CANDIDATES: 'getLocatorCandidates',
  HOVER: 'hover',
  SELECT: 'select',
  DRAG: 'drag',
  PRESS_KEY: 'pressKey',
  WAIT_FOR: 'waitFor',
  PREPARE_FOR_INPUT: 'prepareForInput',
} as const;

const DEFAULT_TOOL_TIMEOUT_MS = 180_000;

type ContentActionType = (typeof ContentAction)[keyof typeof ContentAction];

interface ContentMessage {
  action: ContentActionType;
  params: Record<string, unknown>;
}

interface TelemetryContext {
  traceId?: string;
  spanId?: string;
}

interface ContentResponse {
  success: boolean;
  result?: unknown;
  error?: string;
}

const VALID_ACTIONS = new Set(Object.values(ContentAction));

function installConsoleMonitor(): void {
  const marker = '__browseToolConsoleMonitorInjectorInstalled__';
  if ((globalThis as Record<string, unknown>)[marker]) {
    return;
  }
  (globalThis as Record<string, unknown>)[marker] = true;

  const installer = () => {
    const runtime = window as typeof window & {
      __browseToolConsoleMonitor?: {
        messageCounter: number;
        messages: Array<{
          id: string;
          type: string;
          text: string;
          location?: { url: string; lineNumber: number; columnNumber: number };
          timestamp: string;
        }>;
      };
      __browseToolConsoleMonitorInstalled__?: boolean;
    };

    if (runtime.__browseToolConsoleMonitorInstalled__) {
      return;
    }
    runtime.__browseToolConsoleMonitorInstalled__ = true;

    if (!runtime.__browseToolConsoleMonitor) {
      runtime.__browseToolConsoleMonitor = { messageCounter: 0, messages: [] };
    }
    const state = runtime.__browseToolConsoleMonitor;

    const MAX_MESSAGES = 200;
    const consoleMethods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;

    const stringifyArg = (value: unknown): string => {
      if (typeof value === 'string') {
        return value;
      }
      if (value instanceof Error) {
        return value.stack || value.message;
      }
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    };

    for (const method of consoleMethods) {
      const original = console[method].bind(console);
      console[method] = (...args: unknown[]) => {
        const text = args.map((arg) => stringifyArg(arg)).join(' ');
        state.messages.push({
          id: `msg-${++state.messageCounter}`,
          type: method === 'warn' ? 'warning' : method,
          text,
          location: {
            url: window.location.href,
            lineNumber: 0,
            columnNumber: 0,
          },
          timestamp: new Date().toISOString(),
        });
        if (state.messages.length > MAX_MESSAGES) {
          state.messages.splice(0, state.messages.length - MAX_MESSAGES);
        }
        return original(...args);
      };
    }
  };

  const script = document.createElement('script');
  script.textContent = `(${installer.toString()})();`;
  (document.documentElement || document.head || document.body).appendChild(script);
  script.remove();
}

function extractTelemetryContext(params: Record<string, unknown>): TelemetryContext | undefined {
  const telemetry = params.__browseToolTelemetry;
  if (!telemetry || typeof telemetry !== 'object') {
    return undefined;
  }

  const traceId =
    typeof (telemetry as { traceId?: unknown }).traceId === 'string'
      ? (telemetry as { traceId: string }).traceId
      : undefined;
  const spanId =
    typeof (telemetry as { spanId?: unknown }).spanId === 'string'
      ? (telemetry as { spanId: string }).spanId
      : undefined;

  if (!traceId || !spanId) {
    return undefined;
  }

  return { traceId, spanId };
}

async function emitTelemetry(
  level: 'debug' | 'error',
  message: string,
  action: ContentActionType,
  telemetryContext?: TelemetryContext,
): Promise<boolean> {
  try {
    await chrome.runtime.sendMessage({
      type: 'BROWSER_TELEMETRY_EVENT',
      level,
      message,
      context: telemetryContext,
      attributes: {
        'browse_tool.content.action': action,
        'browse_tool.page.url': location.href,
      },
    });
    return true;
  } catch {
    // The background worker may be gone. Telemetry delivery does not determine the action result.
    return false;
  }
}

function validateMessage(message: unknown): ContentMessage | null {
  if (!message || typeof message !== 'object') return null;
  const msg = message as Record<string, unknown>;
  if (typeof msg.action !== 'string' || !VALID_ACTIONS.has(msg.action as ContentActionType)) return null;
  if (msg.params !== undefined && (typeof msg.params !== 'object' || msg.params === null)) return null;
  return {
    action: msg.action as ContentActionType,
    params: (msg.params as Record<string, unknown>) || {},
  };
}

chrome.runtime.onMessage.addListener(
  (message: unknown, _sender: chrome.runtime.MessageSender, sendResponse: (response: ContentResponse) => void) => {
    const validated = validateMessage(message);
    if (!validated) {
      sendResponse({
        success: false,
        error: 'Invalid message format: missing or invalid action',
      });
      return true;
    }

    const telemetryContext = extractTelemetryContext(validated.params);
    void emitTelemetry('debug', 'content action received', validated.action, telemetryContext);

    handleContentAction(validated)
      .then((result) => {
        void emitTelemetry('debug', 'content action completed', validated.action, telemetryContext);
        sendResponse({ success: true, result });
      })
      .catch((error: Error) => {
        void emitTelemetry('error', error.message, validated.action, telemetryContext);
        sendResponse({ success: false, error: error.message });
      });
    return true; // Async response
  },
);

installConsoleMonitor();

async function handleContentAction(message: ContentMessage): Promise<unknown> {
  const { action, params } = message;

  switch (action) {
    case ContentAction.CLICK:
      return handleClick(params);
    case ContentAction.FILL:
      return handleFill(params);
    case ContentAction.TYPE:
      return handleType(params);
    case ContentAction.GET_SNAPSHOT:
      return buildAccessibilityTree(typeof params.root === 'string' ? params.root : undefined, params.peek === true);
    case ContentAction.EVALUATE_SCRIPT:
      return handleEvaluateScript(params);
    case ContentAction.GET_ELEMENT_INFO:
      return handleGetElementInfo(params);
    case ContentAction.GET_LOCATOR_CANDIDATES:
      return handleGetLocatorCandidates(params);
    case ContentAction.HOVER:
      return handleHover(params);
    case ContentAction.SELECT:
      return handleSelect(params);
    case ContentAction.DRAG:
      return handleDrag(params);
    case ContentAction.PRESS_KEY:
      return handlePressKey(params);
    case ContentAction.WAIT_FOR:
      return handleWaitFor(params);
    case ContentAction.PREPARE_FOR_INPUT:
      return handlePrepareForInput(params);
  }
}

async function handleClick(params: Record<string, unknown>): Promise<void> {
  const locator = params as ElementLocator;
  const element = await locateElement(locator);

  if (!element) {
    throw new Error('Element not found');
  }

  // Scroll element into view
  element.scrollIntoView({ behavior: 'smooth', block: 'center' });

  // Simulate mouse events for realistic click
  const rect = element.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;

  element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x, clientY: y }));
  element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x, clientY: y }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
}

async function handleFill(params: Record<string, unknown>): Promise<void> {
  const locator = params as ElementLocator;
  const value = params.value as string;
  const element = await locateElement(locator);

  if (!element) {
    throw new Error('Element not found');
  }

  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
    throw new Error('Element is not an input or textarea');
  }

  // Focus and clear
  element.focus();
  element.value = '';

  // Set value and dispatch events
  element.value = value;
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

async function handleType(params: Record<string, unknown>): Promise<void> {
  const locator = params as ElementLocator;
  const text = params.text as string;
  const element = await locateElement(locator);

  if (!element) {
    throw new Error('Element not found');
  }

  if (element instanceof HTMLElement) {
    element.focus();
  }

  // Type character by character
  for (const char of text) {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true }));
    element.dispatchEvent(new KeyboardEvent('keypress', { key: char, bubbles: true }));

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      element.value += char;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }

    element.dispatchEvent(new KeyboardEvent('keyup', { key: char, bubbles: true }));
  }
}

async function handleEvaluateScript(params: Record<string, unknown>): Promise<unknown> {
  const script = params.script as string;
  try {
    // oxlint-disable-next-line eslint/no-eval -- Evaluating caller scripts is the explicit browser automation feature.
    return await Promise.resolve((0, eval)(script));
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'Script execution failed', {
      cause: error,
    });
  }
}

async function handleGetElementInfo(params: Record<string, unknown>): Promise<unknown> {
  const locator = params as ElementLocator;
  const element = await locateElement(locator);

  if (!element) {
    return {
      matched: false,
      matchCount: 0,
      element: null,
    };
  }

  const rect = element.getBoundingClientRect();
  return {
    matched: true,
    matchCount: 1,
    element: {
      tagName: element.tagName.toLowerCase(),
      id: element.id,
      className: element.getAttribute('class') || '',
      role: getRole(element),
      accessibleName: getAccessibleName(element),
      label:
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
          ? (element.labels?.[0]?.textContent?.replace(/\s+/g, ' ').trim() ?? null)
          : null,
      placeholder: element.getAttribute('placeholder'),
      testId: element.getAttribute('data-testid') || element.getAttribute('data-test-id'),
      textContent: element.textContent?.replace(/\s+/g, ' ').trim().substring(0, 500) || '',
      value:
        (element instanceof HTMLInputElement && element.type !== 'password') ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
          ? element.value
          : null,
      visible: rect.width > 0 && rect.height > 0,
      enabled: !(
        element instanceof HTMLButtonElement ||
        element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement ||
        element instanceof HTMLTextAreaElement
      )
        ? true
        : !element.disabled,
      rect: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
      field: formFieldFacts(element, typeof params.markRef === 'string' ? params.markRef : undefined),
    },
  };
}

async function handleGetLocatorCandidates(params: Record<string, unknown>): Promise<unknown> {
  const locator = params as ElementLocator;
  const limit = typeof params.limit === 'number' ? Math.max(1, Math.min(10, params.limit)) : 5;
  const normalizeText = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
  const matchesText = (actual: string | null | undefined, expected: string | undefined, exact = false): boolean => {
    if (!expected) {
      return false;
    }
    const normalizedActual = normalizeText(actual);
    const normalizedExpected = normalizeText(expected);
    if (!normalizedActual || !normalizedExpected) {
      return false;
    }
    return exact
      ? normalizedActual === normalizedExpected
      : normalizedActual.toLowerCase().includes(normalizedExpected.toLowerCase());
  };
  const getLabelText = (element: Element): string | null => {
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      return element.labels?.[0]?.textContent ? normalizeText(element.labels[0].textContent) : null;
    }
    const wrappedLabel = element.closest('label');
    return wrappedLabel?.textContent ? normalizeText(wrappedLabel.textContent) : null;
  };

  const SKIP_TAGS = new Set(['html', 'body', 'head', 'script', 'style', 'noscript', 'template', 'meta', 'link']);
  // The caller's own CSS selector or XPath names its elements exactly; resolve both once.
  const named = new Set<Element>();
  const nameAll = (find: () => Iterable<Node | null>): void => {
    try {
      for (const node of find()) if (node instanceof Element) named.add(node);
    } catch (error) {
      // Invalid CSS or XPath contributes no named matches. Rank by the remaining fields.
      if (error instanceof DOMException || error instanceof SyntaxError) return;
      throw error;
    }
  };
  if (locator.selector) nameAll(() => document.querySelectorAll(locator.selector as string));
  if (locator.xpath) {
    nameAll(() => {
      const found = document.evaluate(
        locator.xpath as string,
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null,
      );
      return Array.from({ length: found.snapshotLength }, (_, index) => found.snapshotItem(index));
    });
  }
  const candidates = Array.from(document.querySelectorAll('*'))
    .map((element) => {
      if (SKIP_TAGS.has(element.tagName.toLowerCase()) && !named.has(element)) return null;
      const accessibleName = getAccessibleName(element);
      const label = getLabelText(element);
      const placeholder = element.getAttribute('placeholder');
      const textContent = normalizeText(element.textContent);
      const role = getRole(element);
      const testId = element.getAttribute('data-testid') || element.getAttribute('data-test-id');
      const rect = element.getBoundingClientRect();
      const visible = rect.width > 0 && rect.height > 0;
      const enabled =
        !(
          element instanceof HTMLButtonElement ||
          element instanceof HTMLInputElement ||
          element instanceof HTMLSelectElement ||
          element instanceof HTMLTextAreaElement
        ) || !element.disabled;
      const reasons: string[] = [];
      let score = 0;
      let semanticSignals = 0;
      const exact = locator.exact ?? false;
      const isInteractive =
        role !== 'none' ||
        element instanceof HTMLButtonElement ||
        element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement ||
        element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLAnchorElement && element.hasAttribute('href'));

      if (named.has(element)) {
        score += 70;
        semanticSignals += 1;
        reasons.push('selector match');
      }
      if (locator.role && role === locator.role) {
        score += 30;
        semanticSignals += 1;
        reasons.push('role match');
      }
      if (locator.name) {
        if (matchesText(accessibleName, locator.name, true)) {
          score += 60;
          semanticSignals += 1;
          reasons.push('exact accessible name match');
        } else if (matchesText(accessibleName, locator.name, exact)) {
          score += 35;
          semanticSignals += 1;
          reasons.push('accessible name match');
        }
      }
      if (locator.label) {
        if (matchesText(label, locator.label, true)) {
          score += 55;
          semanticSignals += 1;
          reasons.push('exact label match');
        } else if (matchesText(label, locator.label, exact)) {
          score += 30;
          semanticSignals += 1;
          reasons.push('label match');
        }
      }
      if (locator.placeholder && matchesText(placeholder, locator.placeholder, exact)) {
        score += 25;
        semanticSignals += 1;
        reasons.push('placeholder match');
      }
      if (locator.text && matchesText(textContent, locator.text, exact)) {
        score += 20;
        semanticSignals += 1;
        reasons.push('text match');
      }
      if (locator.testId && testId === locator.testId) {
        score += 50;
        semanticSignals += 1;
        reasons.push('test id match');
      }
      if (isInteractive) {
        score += 8;
        reasons.push('interactive element');
      }
      if (visible) {
        score += 10;
        reasons.push('visible');
      }
      if (enabled) {
        score += 5;
        reasons.push('enabled');
      }
      if (semanticSignals === 0) {
        return null;
      }

      return {
        score,
        reasons,
        candidate: {
          tagName: element.tagName.toLowerCase(),
          id: element.id,
          className: element.getAttribute('class') || '',
          role,
          accessibleName,
          label,
          placeholder,
          testId,
          textContent: textContent.slice(0, 500),
          visible,
          enabled,
          rect: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          },
        },
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null && entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit);

  return {
    totalCandidates: candidates.length,
    candidates,
  };
}

async function handleHover(params: Record<string, unknown>): Promise<void> {
  const locator = params as ElementLocator;
  const element = await locateElement(locator);

  if (!element) {
    throw new Error('Element not found');
  }

  element.scrollIntoView({ behavior: 'smooth', block: 'center' });

  const rect = element.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;

  element.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: x, clientY: y }));
  element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: x, clientY: y }));
  element.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }));
}

async function handleSelect(params: Record<string, unknown>): Promise<void> {
  const locator = params as ElementLocator;
  const value = params.value as string | string[];
  const element = await locateElement(locator);

  if (!element) {
    throw new Error('Element not found');
  }

  if (!(element instanceof HTMLSelectElement)) {
    throw new Error('Element is not a select element');
  }

  const values = Array.isArray(value) ? value : [value];

  for (const option of element.options) {
    option.selected = values.includes(option.value) || values.includes(option.text);
  }

  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

async function handleDrag(params: Record<string, unknown>): Promise<void> {
  const sourceLocator = params.source as ElementLocator;
  const targetLocator = params.target as ElementLocator;

  const sourceElement = await locateElement(sourceLocator);
  const targetElement = await locateElement(targetLocator);

  if (!sourceElement) {
    throw new Error('Source element not found');
  }

  if (!targetElement) {
    throw new Error('Target element not found');
  }

  const sourceRect = sourceElement.getBoundingClientRect();
  const targetRect = targetElement.getBoundingClientRect();

  const sourceX = sourceRect.left + sourceRect.width / 2;
  const sourceY = sourceRect.top + sourceRect.height / 2;
  const targetX = targetRect.left + targetRect.width / 2;
  const targetY = targetRect.top + targetRect.height / 2;
  const dataTransfer = new DataTransfer();

  sourceElement.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: sourceX, clientY: sourceY }));
  sourceElement.dispatchEvent(
    new DragEvent('dragstart', {
      bubbles: true,
      clientX: sourceX,
      clientY: sourceY,
      dataTransfer,
    }),
  );

  targetElement.dispatchEvent(
    new DragEvent('dragenter', {
      bubbles: true,
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    }),
  );
  targetElement.dispatchEvent(
    new DragEvent('dragover', {
      bubbles: true,
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    }),
  );
  targetElement.dispatchEvent(
    new DragEvent('drop', {
      bubbles: true,
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    }),
  );

  sourceElement.dispatchEvent(
    new DragEvent('dragend', {
      bubbles: true,
      clientX: targetX,
      clientY: targetY,
      dataTransfer,
    }),
  );
  targetElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: targetX, clientY: targetY }));
}

async function handlePressKey(params: Record<string, unknown>): Promise<void> {
  const key = params.key as string;
  const modifiers = params.modifiers as string[] | undefined;

  const eventInit: KeyboardEventInit = {
    key,
    bubbles: true,
    ctrlKey: modifiers?.includes('Control') || modifiers?.includes('Ctrl'),
    shiftKey: modifiers?.includes('Shift'),
    altKey: modifiers?.includes('Alt'),
    metaKey: modifiers?.includes('Meta') || modifiers?.includes('Command'),
  };

  const activeElement = document.activeElement || document.body;
  activeElement.dispatchEvent(new KeyboardEvent('keydown', eventInit));
  activeElement.dispatchEvent(new KeyboardEvent('keypress', eventInit));
  activeElement.dispatchEvent(new KeyboardEvent('keyup', eventInit));
}

async function handleWaitFor(params: Record<string, unknown>): Promise<void> {
  const selector = params.selector as string | undefined;
  const text = params.text as string | undefined;
  const state = (params.state as string) || 'visible';
  const timeout = (params.timeout as number) || DEFAULT_TOOL_TIMEOUT_MS;

  const startTime = Date.now();

  while (Date.now() - startTime < timeout) {
    if (selector) {
      const element = await locateElement({ selector });
      if (state === 'visible' && element && isVisible(element)) {
        return;
      }
      if (state === 'hidden' && (!element || !isVisible(element))) {
        return;
      }
      if (state === 'attached' && element) {
        return;
      }
      if (state === 'detached' && !element) {
        return;
      }
    }

    if (text) {
      const found = document.body.textContent?.includes(text);
      if (found) {
        return;
      }
    }

    await Effect.runPromise(Effect.sleep(100));
  }

  throw new Error(`Wait condition not met within ${timeout}ms`);
}

async function handlePrepareForInput(params: Record<string, unknown>): Promise<unknown> {
  const locator = params as ElementLocator;
  const element = await locateElement(locator);

  if (!element) {
    throw new Error('Element not found');
  }

  element.scrollIntoView({ behavior: 'instant', block: 'center' });

  await Effect.runPromise(Effect.sleep(50));

  const rect = element.getBoundingClientRect();
  const point = resolveClickPoint(
    element,
    (x, y) => document.elementFromPoint(x, y),
    parseClickPosition(params.position),
  );

  return {
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    point,
    // The element's own frame origin: sensitive input resolves secrets only for it.
    origin: element.ownerDocument.location.origin,
    tagName: element.tagName.toLowerCase(),
    isFocusable:
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement ||
      element.hasAttribute('contenteditable') ||
      element.getAttribute('tabindex') !== null,
  };
}

function isVisible(element: Element): boolean {
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}
