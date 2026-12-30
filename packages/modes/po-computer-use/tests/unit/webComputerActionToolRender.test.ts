// @scaffold-generated
import { describe, expect, it } from 'vitest';

import {
  computerActionCallSummary,
  computerActionToolName,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/computerActionToolRender';
import { computerToolTitle } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/computerToolView';

describe('the computer_action tool view', () => {
  it('names the tool the package registers', () => {
    expect(computerActionToolName).toBe('computer_action');
    expect(computerToolTitle(computerActionToolName)).toBe('Computer action');
  });

  it('summarises the call', () => {
    expect(computerActionCallSummary({ kind: 'press', elementRef: 'button-1' })).toBe('press button-1');
    expect(computerActionCallSummary({})).toBe('');
  });
});
