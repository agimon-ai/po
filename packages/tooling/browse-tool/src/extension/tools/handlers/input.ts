/**
 * Input Tool Handlers - click, fill, type, upload
 */

import {
  attachTelemetryToParams,
  type CallToolResult,
  ContentAction,
  type ContentResponse,
  createContentMessage,
} from '../../protocol/messages.js';
import { sendMessageToContentScript } from '../../utils/contentScriptInjector.js';
import { acquireDebuggerSession } from '../../utils/debuggerSession.js';
import { cdpClick, cdpFill, cdpType } from './cdp-input.js';
import type { ToolContext } from './index.js';

function pickLocatorParams(args: Record<string, unknown>): Record<string, unknown> {
  return {
    selector: args.selector,
    xpath: args.xpath,
    text: args.text,
    uid: args.uid,
    frame: args.frame,
    role: args.role,
    name: args.name,
    label: args.label,
    placeholder: args.placeholder,
    exact: args.exact,
    testId: args.testId,
  };
}

async function buildLocatorFallbackResult(
  args: Record<string, unknown>,
  tabId: number,
  errorText: string,
): Promise<CallToolResult> {
  const fallbackMessage = createContentMessage(ContentAction.GET_LOCATOR_CANDIDATES, {
    ...attachTelemetryToParams(args, {
      ...pickLocatorParams(args),
      limit: 5,
    }),
  });
  const fallbackResponse: ContentResponse = await sendMessageToContentScript(tabId, fallbackMessage);

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            error: errorText,
            pageId: typeof args.pageId === 'string' ? args.pageId : null,
            selector: pickLocatorParams(args),
            ...(fallbackResponse.success && fallbackResponse.result && typeof fallbackResponse.result === 'object'
              ? fallbackResponse.result
              : {}),
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

interface PreparedElement {
  x: number;
  y: number;
}

const SENSITIVE_TARGET_CHANGED = 'Sensitive input target changed';

async function prepareElement(
  tabId: number,
  args: Record<string, unknown>,
): Promise<{ element: PreparedElement; origin?: string } | { error: CallToolResult }> {
  const message = createContentMessage(ContentAction.PREPARE_FOR_INPUT, {
    ...attachTelemetryToParams(args, { ...pickLocatorParams(args), position: args.position }),
  });
  const response: ContentResponse = await sendMessageToContentScript(tabId, message);

  if (!response.success) {
    if ((response.error || '').includes('Element not found')) {
      return { error: await buildLocatorFallbackResult(args, tabId, response.error || 'Element not found') };
    }
    return {
      error: { content: [{ type: 'text', text: response.error || 'Failed to locate element' }], isError: true },
    };
  }

  const result = response.result as {
    rect: { x: number; y: number; width: number; height: number };
    point?: PreparedElement;
    origin?: string;
  };
  const { rect, point, origin } = result;
  return {
    element: point ?? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
    origin,
  };
}

/**
 * Sensitive input runs in two calls: `sensitive: 'probe'` reports the target frame origin so the
 * host can resolve the secret for it, then the input call carries `expectedOrigin` and is refused
 * when the target now lives in another origin.
 */
async function prepareSensitiveElement(
  tabId: number,
  args: Record<string, unknown>,
): Promise<{ element: PreparedElement } | { error: CallToolResult } | { probe: CallToolResult }> {
  const prepared = await prepareElement(tabId, args);
  if ('error' in prepared) return prepared;
  if (args.sensitive === 'probe') {
    if (!prepared.origin)
      return { error: { content: [{ type: 'text', text: SENSITIVE_TARGET_CHANGED }], isError: true } };
    return { probe: { content: [{ type: 'text', text: JSON.stringify({ origin: prepared.origin }) }] } };
  }
  if (typeof args.expectedOrigin === 'string' && prepared.origin !== args.expectedOrigin) {
    return { error: { content: [{ type: 'text', text: SENSITIVE_TARGET_CHANGED }], isError: true } };
  }
  return prepared;
}

export async function clickHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return { content: [{ type: 'text', text: 'No active tab' }], isError: true };
  }

  try {
    const prepared = await prepareElement(tabId, args);
    if ('error' in prepared) return prepared.error;

    const rawButton = (args.button as string) || 'left';
    const button = rawButton === 'middle' ? 'middle' : rawButton === 'right' ? 'right' : 'left';
    const clickCount = (args.clickCount as number) || 1;

    await cdpClick(tabId, { x: prepared.element.x, y: prepared.element.y, button, clickCount }, _context.liveFence);

    return { content: [{ type: 'text', text: 'Click performed successfully' }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Click failed';
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

export async function fillHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return { content: [{ type: 'text', text: 'No active tab' }], isError: true };
  }

  const value = args.value as string;
  if (value === undefined && args.sensitive !== 'probe') {
    return { content: [{ type: 'text', text: 'value is required' }], isError: true };
  }

  try {
    const prepared = await prepareSensitiveElement(tabId, args);
    if ('error' in prepared) return prepared.error;
    if ('probe' in prepared) return prepared.probe;

    await cdpFill(tabId, prepared.element.x, prepared.element.y, value, _context.liveFence);

    return { content: [{ type: 'text', text: 'Fill performed successfully' }] };
  } catch (error) {
    const errorMessage =
      error instanceof Error && typeof args.expectedOrigin !== 'string' ? error.message : 'Fill failed';
    return { content: [{ type: 'text', text: errorMessage }], isError: true };
  }
}

export async function typeHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return { content: [{ type: 'text', text: 'No active tab' }], isError: true };
  }

  const text = args.text as string;
  if (text === undefined && args.sensitive !== 'probe') {
    return { content: [{ type: 'text', text: 'text is required' }], isError: true };
  }

  try {
    // `text` is the string to type, never a visible-text locator.
    const prepared = await prepareSensitiveElement(tabId, { ...args, text: undefined });
    if ('error' in prepared) return prepared.error;
    if ('probe' in prepared) return prepared.probe;

    await cdpClick(tabId, { x: prepared.element.x, y: prepared.element.y });
    await cdpType(tabId, { text, delay: args.delay as number | undefined });

    return { content: [{ type: 'text', text: 'Type performed successfully' }] };
  } catch (error) {
    const errorMessage =
      error instanceof Error && typeof args.expectedOrigin !== 'string' ? error.message : 'Type failed';
    return { content: [{ type: 'text', text: errorMessage }], isError: true };
  }
}

export async function inspectElementHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  try {
    const message = createContentMessage(ContentAction.GET_ELEMENT_INFO, {
      ...attachTelemetryToParams(args, pickLocatorParams(args)),
      markRef: args.markRef,
    });

    const response: ContentResponse = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return {
        content: [{ type: 'text', text: response.error || 'Inspect element failed' }],
        isError: true,
      };
    }

    const inspection =
      response.result && typeof response.result === 'object'
        ? response.result
        : { matched: false, matchCount: 0, element: null };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              pageId: typeof args.pageId === 'string' ? args.pageId : null,
              selector: pickLocatorParams(args),
              ...inspection,
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Inspect element failed';
    return {
      content: [{ type: 'text', text: errorMessage }],
      isError: true,
    };
  }
}

export async function resolveLocatorHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  try {
    const message = createContentMessage(ContentAction.GET_LOCATOR_CANDIDATES, {
      ...attachTelemetryToParams(args, {
        ...pickLocatorParams(args),
        limit: typeof args.limit === 'number' ? args.limit : 5,
      }),
    });

    const response: ContentResponse = await sendMessageToContentScript(tabId, message);

    if (!response.success) {
      return {
        content: [{ type: 'text', text: response.error || 'Resolve locator failed' }],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              pageId: typeof args.pageId === 'string' ? args.pageId : null,
              selector: pickLocatorParams(args),
              ...(response.result && typeof response.result === 'object' ? response.result : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Resolve locator failed';
    return {
      content: [{ type: 'text', text: errorMessage }],
      isError: true,
    };
  }
}

export async function uploadFileHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const filesInput = args.files;
  const files = Array.isArray(filesInput) ? filesInput : typeof filesInput === 'string' ? [filesInput] : [];
  if (files.length === 0 || files.some((file) => typeof file !== 'string' || !file)) {
    return {
      content: [{ type: 'text', text: 'files is required and must be a string or string[]' }],
      isError: true,
    };
  }

  const markerAttr = 'data-browse-tool-upload-id';
  const markerValue = `upload-${crypto.randomUUID()}`;

  try {
    const [markerResult] = await globalThis.chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [pickLocatorParams(args), markerAttr, markerValue],
      func: (locator: Record<string, unknown>, attrName: string, attrValue: string) => {
        const normalizeText = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
        const matchesText = (actual: string | null | undefined, expected: string, exact = false): boolean => {
          const normalizedActual = normalizeText(actual);
          const normalizedExpected = normalizeText(expected);
          if (!normalizedActual || !normalizedExpected) {
            return false;
          }
          return exact
            ? normalizedActual === normalizedExpected
            : normalizedActual.toLowerCase().includes(normalizedExpected.toLowerCase());
        };
        const unquoteSelectorText = (rawText: string): { text: string; exact: boolean } => {
          const text = rawText.trim();
          const quote = text[0];
          if ((quote === '"' || quote === "'") && text.endsWith(quote)) {
            return { text: text.slice(1, -1), exact: true };
          }
          return { text, exact: false };
        };
        const parseSelectorShortcut = (
          selector: string,
        ): { kind: 'text' | 'hasText'; text: string; tagName?: string; exact: boolean } | null => {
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
        };
        const formatUnsupportedSelectorError = (selector: string, error: unknown): Error => {
          const reason = error instanceof Error ? error.message : String(error);
          return new Error(
            `Unsupported CSS selector "${selector}": ${reason}. If you meant Playwright syntax, use text/name/role fields instead. Supported selector shortcuts are text=... and tag:has-text("...").`,
          );
        };
        type SearchRoot = Document | ShadowRoot;
        const collectSearchRoots = (root: SearchRoot, roots: SearchRoot[] = []): SearchRoot[] => {
          roots.push(root);
          root.querySelectorAll('*').forEach((element) => {
            if (element.shadowRoot) {
              collectSearchRoots(element.shadowRoot, roots);
            }
          });
          return roots;
        };
        const getSearchRoots = (): SearchRoot[] => collectSearchRoots(document);
        const querySelectorDeep = (selector: string, roots = getSearchRoots()): Element | null => {
          for (const root of roots) {
            try {
              const element = root.querySelector(selector);
              if (element) {
                return element;
              }
            } catch (error) {
              throw formatUnsupportedSelectorError(selector, error);
            }
          }
          return null;
        };
        const querySelectorAllDeep = (selector: string, roots = getSearchRoots()): Element[] =>
          roots.flatMap((root) => {
            try {
              return Array.from(root.querySelectorAll(selector));
            } catch (error) {
              throw formatUnsupportedSelectorError(selector, error);
            }
          });
        const queryById = (id: string, rootNode: Node = document): Element | null => {
          const escapedId = CSS.escape(id);
          const root = rootNode instanceof Document || rootNode instanceof ShadowRoot ? rootNode : document;
          return root.querySelector(`#${escapedId}`) ?? querySelectorDeep(`#${escapedId}`);
        };
        const getAssociatedControl = (label: HTMLLabelElement): Element | null => {
          if (label.control) {
            return label.control;
          }
          const forAttr = label.getAttribute('for');
          if (forAttr) {
            const target = queryById(forAttr, label.getRootNode());
            if (target) {
              return target;
            }
          }
          return label.querySelector('input,select,textarea,button');
        };
        const getRole = (element: Element): string => {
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
        };
        const getAccessibleName = (element: Element): string => {
          const ariaLabel = element.getAttribute('aria-label');
          if (ariaLabel) {
            return normalizeText(ariaLabel);
          }
          const labelledBy = element.getAttribute('aria-labelledby');
          if (labelledBy) {
            const labels = labelledBy
              .split(/\s+/)
              .map((id) => normalizeText(queryById(id, element.getRootNode())?.textContent))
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
              const label = querySelectorDeep(`label[for="${CSS.escape(element.id)}"]`);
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
          return normalizeText(element.textContent);
        };
        const findByText = (text: string, exact = false): Element | null => {
          for (const element of querySelectorAllDeep('*')) {
            if (!matchesText(element.textContent, text, exact)) {
              continue;
            }
            if (element instanceof HTMLLabelElement) {
              const control = getAssociatedControl(element);
              if (control) {
                return control;
              }
            }
            return element;
          }
          return null;
        };

        const locateElement = (): Element | null => {
          const roots = getSearchRoots();
          if (typeof locator.role === 'string' && locator.role) {
            const elements = querySelectorAllDeep('*', roots).filter((element) => getRole(element) === locator.role);
            const candidate =
              typeof locator.name === 'string' && locator.name
                ? elements.find((element) =>
                    matchesText(getAccessibleName(element), locator.name as string, Boolean(locator.exact)),
                  )
                : elements[0];
            if (candidate) {
              return candidate;
            }
          }

          if (typeof locator.label === 'string' && locator.label) {
            const labels = querySelectorAllDeep('label', roots).filter((element) =>
              matchesText(element.textContent, locator.label as string, Boolean(locator.exact)),
            );
            for (const label of labels) {
              const control = getAssociatedControl(label as HTMLLabelElement);
              if (control) {
                return control;
              }
            }
            if (labels[0]) {
              return labels[0];
            }
          }

          if (typeof locator.placeholder === 'string' && locator.placeholder) {
            const element = querySelectorAllDeep('[placeholder]', roots).find((candidate) =>
              matchesText(candidate.getAttribute('placeholder'), locator.placeholder as string, Boolean(locator.exact)),
            );
            if (element) {
              return element;
            }
          }

          if (typeof locator.xpath === 'string' && locator.xpath) {
            const result = document.evaluate(locator.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
            if (result.singleNodeValue instanceof Element) {
              return result.singleNodeValue;
            }
          }

          if (typeof locator.testId === 'string' && locator.testId) {
            const element = querySelectorDeep(`[data-testid="${CSS.escape(locator.testId)}"]`, roots);
            if (element) {
              return element;
            }
          }

          if (typeof locator.selector === 'string' && locator.selector) {
            const shortcut = parseSelectorShortcut(locator.selector);
            if (shortcut?.kind === 'text') {
              const element = findByText(shortcut.text, shortcut.exact);
              if (element) {
                return element;
              }
            } else if (shortcut?.kind === 'hasText') {
              const selector = shortcut.tagName ?? '*';
              const element = querySelectorAllDeep(selector, roots).find((candidate) =>
                matchesText(candidate.textContent, shortcut.text),
              );
              if (element) {
                return element;
              }
            } else {
              const element = querySelectorDeep(locator.selector, roots);
              if (element) {
                return element;
              }
            }
          }

          if (typeof locator.text === 'string' && locator.text) {
            const element = findByText(locator.text, Boolean(locator.exact));
            if (element) {
              return element;
            }
          }

          if (typeof locator.uid === 'string' && locator.uid) {
            const element = querySelectorDeep(`[data-browse-tool-uid="${locator.uid}"]`, roots);
            if (element) {
              return element;
            }
          }

          return querySelectorDeep('input[type="file"]', roots);
        };

        const resolveFileInput = (element: Element | null): HTMLInputElement | null => {
          if (!element) {
            return null;
          }
          if (element instanceof HTMLInputElement && element.type === 'file') {
            return element;
          }
          if (element instanceof HTMLLabelElement && element.htmlFor) {
            const labelled = queryById(element.htmlFor, element.getRootNode());
            if (labelled instanceof HTMLInputElement && labelled.type === 'file') {
              return labelled;
            }
          }
          const nested =
            element.querySelector('input[type="file"]') ??
            (element.shadowRoot ? querySelectorDeep('input[type="file"]', [element.shadowRoot]) : null);
          return nested instanceof HTMLInputElement ? nested : null;
        };

        const input = resolveFileInput(locateElement());
        if (!input) {
          throw new Error('File input element not found');
        }

        input.setAttribute(attrName, attrValue);
        return {
          ok: true,
          multiple: input.multiple,
        };
      },
    });

    if (!markerResult?.result || typeof markerResult.result !== 'object') {
      return {
        content: [{ type: 'text', text: 'Failed to resolve file input element' }],
        isError: true,
      };
    }

    const releaseDebugger = await acquireDebuggerSession(tabId);
    try {
      const objectResult = (await globalThis.chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `(() => {
          const collectRoots = (root, roots = []) => {
            roots.push(root);
            root.querySelectorAll('*').forEach((element) => {
              if (element.shadowRoot) collectRoots(element.shadowRoot, roots);
            });
            return roots;
          };
          for (const root of collectRoots(document)) {
            const input = root.querySelector('input[${markerAttr}="${markerValue}"]');
            if (input) return input;
          }
          return null;
        })()`,
        returnByValue: false,
      })) as { result?: { objectId?: string; subtype?: string } };

      const objectId = objectResult.result?.objectId;
      if (!objectId || objectResult.result?.subtype === 'null') {
        throw new Error('Failed to resolve file input node');
      }

      await globalThis.chrome.debugger.sendCommand({ tabId }, 'DOM.setFileInputFiles', {
        objectId,
        files,
      });
    } finally {
      await releaseDebugger();

      try {
        await globalThis.chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          args: [markerAttr, markerValue],
          func: (attrName, attrValue) => {
            const collectRoots = (root: Document | ShadowRoot, roots: Array<Document | ShadowRoot> = []) => {
              roots.push(root);
              root.querySelectorAll('*').forEach((element) => {
                if (element.shadowRoot) {
                  collectRoots(element.shadowRoot, roots);
                }
              });
              return roots;
            };
            for (const root of collectRoots(document)) {
              const element = root.querySelector(`input[${attrName}="${attrValue}"]`);
              if (element instanceof HTMLInputElement) {
                element.removeAttribute(attrName);
                return;
              }
            }
          },
        });
      } catch {
        // Ignore cleanup failures
      }
    }

    return {
      content: [{ type: 'text', text: `Uploaded ${files.length} file(s) successfully` }],
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Upload failed';
    return {
      content: [{ type: 'text', text: errorMessage }],
      isError: true,
    };
  }
}
