import { describe, expect, it } from 'vitest';

import { PO_RUN_CONFIG_KEYS, poRunConfigSchema, poTemplateRunConfigSchema } from '../../src/schemas/runConfig';
import { WorkflowDefinitionSchema } from '../../src/schemas/workflowEngine';

function message(result: { success: boolean; error?: { issues: { message: string }[] } }): string | undefined {
  return result.success ? undefined : result.error?.issues[0]?.message;
}

describe('retired workflow configuration keys', () => {
  it.each([
    ['strict', poRunConfigSchema],
    ['templated', poTemplateRunConfigSchema],
  ])('refuses runConfig.majorMode on the %s schema', (_name, schema) => {
    expect(message(schema.safeParse({ majorMode: 'dev' }))).toBe('runConfig.majorMode was renamed to preset');
    expect(schema.safeParse({ preset: 'dev' }).success).toBe(true);
  });

  it.each([
    ['strict', poRunConfigSchema],
    ['templated', poTemplateRunConfigSchema],
  ])('refuses runConfig.minorModes on the %s schema', (_name, schema) => {
    expect(message(schema.safeParse({ minorModes: ['plan'] }))).toBe('runConfig.minorModes was renamed to modes');
    expect(schema.safeParse({ modes: ['plan'] }).success).toBe(true);
  });

  it('keeps the retired key out of the host keys doctor checks against', () => {
    expect(PO_RUN_CONFIG_KEYS).toContain('preset');
    expect(PO_RUN_CONFIG_KEYS).not.toContain('majorMode');
    expect(PO_RUN_CONFIG_KEYS).not.toContain('minorModes');
  });

  it('refuses sessionConfig.majorMode', () => {
    const result = WorkflowDefinitionSchema.shape.sessionConfig.safeParse({ majorMode: 'dev' });

    expect(message(result)).toBe('sessionConfig.majorMode was renamed to preset');
  });
});
