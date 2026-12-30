// @scaffold-generated
import { describe, expect, it } from 'vitest';

import { computerStateToolName } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/computerStateToolRender';
import { computerToolTitle } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/computerToolView';

describe('the computer_state tool view', () => {
  it('names the tool the package registers and maps person-facing titles', () => {
    expect(computerStateToolName).toBe('computer_state');
    expect(computerToolTitle('computer_state')).toBe('Inspect approved target');
    expect(computerToolTitle('computer_targets')).toBe('List windows');
    expect(computerToolTitle('computer_request')).toBe('Request control');
  });
});
