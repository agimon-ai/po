import { Liquid } from 'liquidjs';

import { escapeShellArg } from '../workflowShell';
import type { WorkflowCommandTemplateValues } from './type';

const commandTemplates = new Liquid({ strictVariables: true, strictFilters: true, lenientIf: true });
commandTemplates.registerFilter('shell', (value: unknown) =>
  // Liquid filters deliberately accept arbitrary values with native string coercion.
  // oxlint-disable-next-line typescript/no-base-to-string
  escapeShellArg(Array.isArray(value) ? value.join(',') : String(value ?? '')),
);

/** Render a Liquid workflow command template with the same strict shell semantics as the workflow engine. */
export function renderWorkflowCommandTemplate(template: string, values: WorkflowCommandTemplateValues): string {
  return commandTemplates.parseAndRenderSync(template, values).trim();
}

/** Return top-level variables referenced by a workflow command template. */
export function workflowCommandTemplateVariables(template: string): string[] {
  return commandTemplates.globalVariablesSync(template);
}
