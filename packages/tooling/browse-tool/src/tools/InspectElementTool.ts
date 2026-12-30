/// <reference lib="dom" />

/**
 * InspectElementTool
 *
 * DESIGN PATTERNS:
 * - Extends BaseTool for common functionality
 * - Service delegation for element location
 * - Returns structured JSON diagnostics for agent recovery workflows
 *
 * CODING STANDARDS:
 * - Use TOOL_NAME constant with snake_case
 * - Avoid throwing for "not found" outcomes when structured diagnostics are more useful
 * - Keep DOM metadata extraction self-contained
 */

import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { type FormFieldFacts, formFieldFacts } from '../extension/content/form-field-facts.js';
import type { IBrowserService } from '../services/BrowserService.js';
import {
  type ElementSelector,
  ElementSelectorSchema,
  type IElementLocatorService,
} from '../services/ElementLocatorService.js';
import type { IPageRegistry } from '../services/PageRegistry.js';
import { getRuntimeSuppressionId, isPageCaptureSuppressed } from '../services/SensitiveInputPolicy.js';
import type { ToolExecutor } from '../services/ToolExecutor.js';
import type { ToolDefinition } from '../types/index.js';
import { BaseTool, type PageTargetInput } from './BaseTool.js';

export interface InspectElementToolInput extends ElementSelector, PageTargetInput {
  markRef?: boolean;
}

export const InspectElementToolInputSchema = ElementSelectorSchema.extend({
  pageId: z.string().describe('Page ID to operate on'),
  markRef: z.boolean().optional().describe('Return a temporary, page-local element reference'),
});

interface ElementInspection {
  tagName: string;
  id: string;
  className: string;
  role: string;
  accessibleName: string;
  label: string | null;
  placeholder: string | null;
  testId: string | null;
  textContent: string;
  value: string | null;
  visible: boolean;
  enabled: boolean;
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null;
  field: FormFieldFacts;
}

export class InspectElementTool extends BaseTool<InspectElementToolInput> {
  static readonly TOOL_NAME = 'browser_inspect_element';

  constructor(
    pageRegistry: IPageRegistry,
    browserService: IBrowserService,
    toolExecutor: ToolExecutor,
    private readonly elementLocator: IElementLocatorService,
  ) {
    super(pageRegistry, browserService, toolExecutor);
  }

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return InspectElementToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: InspectElementTool.TOOL_NAME,
      description:
        'Inspects a matching element and returns structured metadata such as role, accessible name, label, visibility, and bounds. Use this for selector debugging and agent recovery.',
      inputSchema: z.toJSONSchema(InspectElementToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: InspectElementToolInput): Promise<CallToolResult> {
    if (input.markRef) {
      const entry = this.pageRegistry.get(input.pageId);
      if (entry && isPageCaptureSuppressed(entry.id, getRuntimeSuppressionId(this.pageRegistry), entry.page ?? entry))
        return this.error('Capture is suppressed on a page that received sensitive input');
    }
    const ref = input.markRef ? globalThis.crypto.randomUUID() : undefined;
    return this.safeExecute(async () =>
      this.executeWithMode(InspectElementTool.TOOL_NAME, input.pageId, { ...input, markRef: ref }, async () => {
        const page = this.resolvePage(input.pageId);
        const selector = this.buildSelector(input);
        const locator = await this.elementLocator.locateAll(page, selector);
        const matchCount = await locator.count();

        if (matchCount === 0) {
          return this.successJson({
            pageId: input.pageId,
            selector,
            matched: false,
            matchCount: 0,
            element: null,
          });
        }

        const firstMatch = locator.first();
        const [visible, enabled, rect, field, element] = await Promise.all([
          firstMatch.isVisible().catch(() => false),
          firstMatch.isEnabled().catch(() => false),
          firstMatch.boundingBox().catch(() => null),
          firstMatch.evaluate(formFieldFacts, ref),
          firstMatch.evaluate((node) => {
            const normalizeText = (value: string | null | undefined): string =>
              (value ?? '').replace(/\s+/g, ' ').trim();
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

              const labelText = getLabelText(element);
              if (labelText) {
                return labelText;
              }

              if (element instanceof HTMLInputElement && element.placeholder) {
                return normalizeText(element.placeholder);
              }

              if (element instanceof HTMLImageElement && element.alt) {
                return normalizeText(element.alt);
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
            const value =
              (node instanceof HTMLInputElement && node.type !== 'password') ||
              node instanceof HTMLTextAreaElement ||
              node instanceof HTMLSelectElement
                ? node.value
                : null;

            return {
              tagName: node.tagName.toLowerCase(),
              id: node.id || '',
              className: node.getAttribute('class') || '',
              role: getRole(node),
              accessibleName: getAccessibleName(node),
              label: getLabelText(node),
              placeholder: node.getAttribute('placeholder'),
              testId: node.getAttribute('data-testid') || node.getAttribute('data-test-id'),
              textContent: normalizeText(node.textContent).slice(0, 500),
              value,
            };
          }),
        ]);

        const inspection: ElementInspection = {
          ...element,
          visible,
          enabled,
          field,
          rect: rect
            ? {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
              }
            : null,
        };

        return this.successJson({
          pageId: input.pageId,
          selector,
          matched: true,
          matchCount,
          element: inspection,
        });
      }),
    );
  }

  private buildSelector(input: InspectElementToolInput): ElementSelector {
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
