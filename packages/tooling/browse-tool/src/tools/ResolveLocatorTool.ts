/// <reference lib="dom" />

/**
 * ResolveLocatorTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Returns ranked candidates for selector recovery workflows
 * - Supports both Playwright and extension execution paths
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Frame, Page } from 'playwright';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import { type ElementSelector, ElementSelectorSchema } from '../services/ElementLocatorService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface ResolveLocatorToolInput extends ElementSelector, PageTargetInput {
  limit?: number;
}

export const ResolveLocatorToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  limit: z.number().int().min(1).max(10).optional().default(5).describe('Maximum number of candidates to return'),
});

export async function resolveLocatorCandidates(
  page: Page,
  selector: ElementSelector,
  limit = 5,
): Promise<{
  totalCandidates: number;
  candidates: Array<{
    score: number;
    reasons: string[];
    candidate: {
      tagName: string;
      id: string;
      className: string;
      role: string;
      accessibleName: string;
      label: string | null;
      placeholder: string | null;
      testId: string | null;
      textContent: string;
      visible: boolean;
      enabled: boolean;
      rect: { x: number; y: number; width: number; height: number };
    };
  }>;
}> {
  const context = await resolveContext(page, selector.frame);
  return context.evaluate(
    ({ selector: selectorSpec, limit: candidateLimit }) => {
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
          if (typeof element.labels?.length === 'number' && element.labels.length > 0) {
            return normalizeText(element.labels[0]?.textContent);
          }
          if (element.id) {
            const explicitLabel = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
            if (explicitLabel?.textContent) {
              return normalizeText(explicitLabel.textContent);
            }
          }
        }
        const wrappedLabel = element.closest('label');
        return wrappedLabel?.textContent ? normalizeText(wrappedLabel.textContent) : null;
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
            .map((id) => normalizeText(document.getElementById(id)?.textContent))
            .filter(Boolean);
          if (labels.length > 0) {
            return labels.join(' ');
          }
        }
        const label = getLabelText(element);
        if (label) {
          return label;
        }
        if (element instanceof HTMLInputElement && element.placeholder) {
          return normalizeText(element.placeholder);
        }
        return normalizeText(element.textContent);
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
          button: 'button',
          img: 'img',
          option: 'option',
          select: 'combobox',
          textarea: 'textbox',
        };
        return roleMap[tagName] || 'none';
      };
      const SKIP_TAGS = new Set(['html', 'body', 'head', 'script', 'style', 'noscript', 'template', 'meta', 'link']);
      // The caller's own CSS selector or XPath names its elements exactly; resolve both once.
      const named = new Set<Element>();
      const nameAll = (find: () => Iterable<Node | null>): void => {
        try {
          for (const node of find()) if (node instanceof Element) named.add(node);
        } catch {
          // Not plain CSS or XPath (the text= shortcut, a typo): nothing is named, and the other fields still rank.
        }
      };
      if (selectorSpec.selector) nameAll(() => document.querySelectorAll(selectorSpec.selector as string));
      if (selectorSpec.xpath) {
        nameAll(() => {
          const found = document.evaluate(
            selectorSpec.xpath as string,
            document,
            null,
            XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
            null,
          );
          return Array.from({ length: found.snapshotLength }, (_, index) => found.snapshotItem(index));
        });
      }
      const scoreCandidate = (element: Element) => {
        if (SKIP_TAGS.has(element.tagName.toLowerCase()) && !named.has(element)) return null;
        const exact = selectorSpec.exact ?? false;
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
        let score = 0;
        let semanticSignals = 0;
        const reasons: string[] = [];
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
        if (selectorSpec.role && role === selectorSpec.role) {
          score += 30;
          semanticSignals += 1;
          reasons.push('role match');
        }
        if (selectorSpec.name) {
          if (matchesText(accessibleName, selectorSpec.name, true)) {
            score += 60;
            semanticSignals += 1;
            reasons.push('exact accessible name match');
          } else if (matchesText(accessibleName, selectorSpec.name, exact)) {
            score += 35;
            semanticSignals += 1;
            reasons.push('accessible name match');
          }
        }
        if (selectorSpec.label) {
          if (matchesText(label, selectorSpec.label, true)) {
            score += 55;
            semanticSignals += 1;
            reasons.push('exact label match');
          } else if (matchesText(label, selectorSpec.label, exact)) {
            score += 30;
            semanticSignals += 1;
            reasons.push('label match');
          }
        }
        if (selectorSpec.placeholder && matchesText(placeholder, selectorSpec.placeholder, exact)) {
          score += 25;
          semanticSignals += 1;
          reasons.push('placeholder match');
        }
        if (selectorSpec.text && matchesText(textContent, selectorSpec.text, exact)) {
          score += 20;
          semanticSignals += 1;
          reasons.push('text match');
        }
        if (selectorSpec.testId && testId === selectorSpec.testId) {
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
            id: element.id || '',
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
      };

      const allCandidates = Array.from(document.querySelectorAll('*'))
        .map((element) => scoreCandidate(element))
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null && entry.score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, candidateLimit);

      return {
        totalCandidates: allCandidates.length,
        candidates: allCandidates,
      };
    },
    { selector, limit },
  );
}

export class ResolveLocatorTool extends BaseTool<ResolveLocatorToolInput> {
  static readonly TOOL_NAME = 'browser_resolve_locator';

  constructor(pageRegistry: IPageRegistry, browserService: IBrowserService, toolExecutor: ToolExecutor) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return ResolveLocatorToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: ResolveLocatorTool.TOOL_NAME,
      description:
        'Returns ranked locator candidates for a selector intent. Use this after a failed click/fill to recover using semantic matches instead of brittle guesses.',
      inputSchema: z.toJSONSchema(ResolveLocatorToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: ResolveLocatorToolInput): Promise<CallToolResult> {
    return this.safeExecute(async () =>
      this.executeWithMode(
        ResolveLocatorTool.TOOL_NAME,
        input.pageId,
        input as unknown as Record<string, unknown>,
        async () => {
          const page = this.resolvePage(input.pageId);
          const selector = this.buildSelector(input);
          const result = await resolveLocatorCandidates(page, selector, input.limit ?? 5);

          return this.successJson({
            pageId: input.pageId,
            selector,
            ...result,
          });
        },
      ),
    );
  }

  private buildSelector(input: ResolveLocatorToolInput): ElementSelector {
    return {
      uid: input.uid,
      role: input.role,
      name: input.name,
      label: input.label,
      placeholder: input.placeholder,
      testId: input.testId,
      text: input.text,
      exact: input.exact,
      selector: input.selector,
      xpath: input.xpath,
      frame: input.frame,
    };
  }
}

async function resolveContext(page: Page, frameSelector?: string): Promise<Page | Frame> {
  if (!frameSelector) {
    return page;
  }

  const frameHandle = await page.locator(frameSelector).first().elementHandle();
  const frame = await frameHandle?.contentFrame();
  if (!frame) {
    throw new Error(`Frame not found: ${frameSelector}`);
  }
  return frame;
}
