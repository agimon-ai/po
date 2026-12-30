import { describe, expect, it } from 'vitest';

import {
  computerExecCallSummary,
  computerExecToolName,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/computerExecToolRender';

describe('the computer_exec tool view', () => {
  it('names and summarises the registered tool', () => {
    expect(computerExecToolName).toBe('computer_exec');
    expect(computerExecCallSummary({ scriptPath: '/trusted/fill-form.ts' })).toBe('/trusted/fill-form.ts');
    expect(computerExecCallSummary({})).toBe('');
  });
});
