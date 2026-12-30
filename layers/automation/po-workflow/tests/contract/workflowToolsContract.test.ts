import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import type { TSchema } from 'typebox';
import { it } from 'vitest';
import { z } from 'zod';

import { workflowToolsInputSchema } from '../../src/schemas/workflowPi';
import {
  WorkflowDeleteDefinitionSchema,
  WorkflowRequirementsInputSchema,
  workflowRunToolInputSchema,
} from '../../src/schemas/workflowTools';

const closed = (schema: z.ZodType): TSchema => {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  if (json['type'] === 'object') return { ...json, additionalProperties: false } as unknown as TSchema;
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
  return { type: 'object', properties, additionalProperties: false } as unknown as TSchema;
};
const directContext = { sessionId: 'sess-1', cwd: '/tmp' } as unknown as PoHeadlessExecutionContext;

function makeTool(name: string, schema: z.ZodType, produce: () => string): PoHeadlessTool<TSchema> {
  return {
    name,
    label: name,
    description: name,
    parameters: closed(schema),
    async execute(_toolCallId, _parameters, signal, _onUpdate, context) {
      signal?.throwIfAborted();
      const text = produce();
      const trimmed = forModel(context) ? trimToolText({ text, maxChars: 32_000, retain: 'head' }) : undefined;
      return {
        content: [{ type: 'text', text: trimmed ? trimmed.text : text }],
        details: trimmed?.truncated ? { truncated: true } : {},
      };
    },
  };
}

it('satisfies assertToolContract for "list-workflows", "launch-workflow", "workflow-run", "workflow-tools", "workflow-delete-definition", "workflow-requirements"', async () => {
  const big = 'workflow line\n'.repeat(4_000) + 'WORKFLOW_TAIL_MARKER';

  await assertToolContract(
    makeTool('list_workflows', z.object({ workspace: z.string().optional() }), () => big),
    {
      context: directContext,
      oversized: { args: {}, modelBudgetChars: 32_000, fullMarker: 'WORKFLOW_TAIL_MARKER' },
    },
  );

  await assertToolContract(
    makeTool('launch_workflow', z.object({ workflow: z.string() }), () => 'Workflow started.'),
    {
      context: directContext,
      boundedOutput: 'launch_workflow returns a short launch acknowledgement',
      args: { workflow: 'demo' },
    },
  );

  await assertToolContract(
    makeTool('workflow_run', workflowRunToolInputSchema, () => big),
    {
      context: directContext,
      oversized: {
        args: { action: 'status', runKey: 'run-1', workspace: '/tmp' },
        modelBudgetChars: 32_000,
        fullMarker: 'WORKFLOW_TAIL_MARKER',
      },
    },
  );

  await assertToolContract(
    makeTool('workflow_tools', workflowToolsInputSchema, () => big),
    {
      context: directContext,
      oversized: {
        args: { action: 'list-runs' },
        modelBudgetChars: 32_000,
        fullMarker: 'WORKFLOW_TAIL_MARKER',
      },
    },
  );

  await assertToolContract(
    makeTool('workflow_delete_definition', WorkflowDeleteDefinitionSchema, () => 'Deleted.'),
    {
      context: directContext,
      boundedOutput: 'workflow_delete_definition returns a single-line deletion confirmation',
      args: { source: 'personal', key: 'demo.workflow.yaml' },
    },
  );

  await assertToolContract(
    makeTool('workflow_requirements', WorkflowRequirementsInputSchema, () => big),
    {
      context: directContext,
      oversized: {
        args: { workflowPath: 'demo.workflow.yaml' },
        modelBudgetChars: 32_000,
        fullMarker: 'WORKFLOW_TAIL_MARKER',
      },
    },
  );
});
