import { Schema as S } from 'effect';

import { workflowToolsInputSchema } from '../../schemas/workflowPi';
import { workflowToolJson } from '../../schemas/workflowSchema';
import {
  ListWorkflowsInputSchema,
  RunWorkflowInputSchema,
  workflowRunToolInputSchema,
  WorkflowDeleteDefinitionSchema,
  WorkflowRequirementsInputSchema,
} from '../../schemas/workflowTools';

const schemas = {
  list: ListWorkflowsInputSchema,
  launch: RunWorkflowInputSchema,
  run: workflowRunToolInputSchema,
  tools: workflowToolsInputSchema,
  delete: WorkflowDeleteDefinitionSchema,
  requirements: WorkflowRequirementsInputSchema,
} as const;

const closedJsonSchema = (schema: S.Constraint) => {
  const json = workflowToolJson(schema);
  if (json['type'] === 'object') return { ...json, additionalProperties: false };
  const rawBranches = json['oneOf'] ?? json['anyOf'];
  const branches = Array.isArray(rawBranches) ? (rawBranches as Record<string, unknown>[]) : [];
  const properties: Record<string, unknown> = {};
  for (const branch of branches) {
    const props = branch?.['properties'] as Record<string, Record<string, unknown>> | undefined;
    if (!props) continue;
    for (const [key, prop] of Object.entries(props)) {
      const prev = properties[key] as Record<string, unknown> | undefined;
      if (prev && ('const' in prev || 'enum' in prev) && ('const' in prop || 'enum' in prop)) {
        const vals = [
          ...('enum' in prev ? (prev['enum'] as unknown[]) : [prev['const']]),
          ...('enum' in prop ? (prop['enum'] as unknown[]) : [prop['const']]),
        ];
        properties[key] = { type: prop['type'] ?? prev['type'] ?? 'string', enum: [...new Set(vals)] };
      } else if (!prev) {
        properties[key] = prop;
      }
    }
  }
  return { type: 'object', properties, additionalProperties: false };
};

/** Only compile package constants. Each session gets a detached, mutable descriptor. */
export function makeToolSchemaReader() {
  const compiled = new Map<keyof typeof schemas, string>();
  return (key: keyof typeof schemas): Record<string, unknown> => {
    let encoded = compiled.get(key);
    if (encoded === undefined) {
      encoded = JSON.stringify(closedJsonSchema(schemas[key]));
      compiled.set(key, encoded);
    }
    return JSON.parse(encoded) as Record<string, unknown>;
  };
}
