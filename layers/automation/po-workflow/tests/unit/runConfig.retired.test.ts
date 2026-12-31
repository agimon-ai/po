import { Schema as S } from 'effect';
import { describe, expect, it } from 'vitest';

import { PO_RUN_CONFIG_KEYS, poRunConfigSchema, poTemplateRunConfigSchema } from '../../src/schemas/runConfig';
import { WorkflowDefinitionSchema } from '../../src/schemas/workflowEngine';

describe('retired workflow configuration keys', () => {
  it.each([
    ['strict', poRunConfigSchema],
    ['templated', poTemplateRunConfigSchema],
  ])('refuses runConfig.majorMode on the %s schema', (_name, schema) => {
    expect(() => S.decodeUnknownSync(schema)({ majorMode: 'dev' })).toThrow(
      'runConfig.majorMode was renamed to preset',
    );
    expect(S.decodeUnknownResult(schema)({ preset: 'dev' })._tag).toBe('Success');
  });

  it.each([
    ['strict', poRunConfigSchema],
    ['templated', poTemplateRunConfigSchema],
  ])('refuses runConfig.minorModes on the %s schema', (_name, schema) => {
    expect(() => S.decodeUnknownSync(schema)({ minorModes: ['plan'] })).toThrow(
      'runConfig.minorModes was renamed to modes',
    );
    expect(S.decodeUnknownResult(schema)({ modes: ['plan'] })._tag).toBe('Success');
  });

  it('keeps the retired key out of the host keys doctor checks against', () => {
    expect(PO_RUN_CONFIG_KEYS).toContain('preset');
    expect(PO_RUN_CONFIG_KEYS).not.toContain('majorMode');
    expect(PO_RUN_CONFIG_KEYS).not.toContain('minorModes');
  });

  it('refuses sessionConfig.majorMode', () => {
    const decode = () => S.decodeUnknownSync(WorkflowDefinitionSchema.fields.sessionConfig)({ majorMode: 'dev' });

    expect(decode).toThrow('sessionConfig.majorMode was renamed to preset');
  });
});
