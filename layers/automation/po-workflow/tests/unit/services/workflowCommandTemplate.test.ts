import { describe, expect, it } from 'vitest';

import { renderWorkflowCommandTemplate } from '../../../src/exports';
import { WorkflowParserService } from '../../../src/services/WorkflowParserService';
import { createTestWorkflowRuntime } from '../../helpers/workflowRuntime';

describe('renderWorkflowCommandTemplate', () => {
  it('matches the parser renderer for shell-quoted prompts and special characters', () => {
    const template = 'agent --prompt {{ prompt | shell }} --items {{ items | shell }}';
    const values = { prompt: "a $HOME's `prompt`", items: ['one', 'two'] };
    const parser = new WorkflowParserService(
      createTestWorkflowRuntime({
        cwd: process.cwd(),
        homeDirectory: process.cwd(),
        temporaryDirectory: process.cwd(),
        baseEnvironment: {},
      }),
    );

    expect(renderWorkflowCommandTemplate(template, values)).toBe(parser.renderCommandTemplate(template, values));
    expect(renderWorkflowCommandTemplate(template, values)).toContain("'a $HOME'\\''s `prompt`'");
  });

  it('preserves missing-variable and filter behavior from the strict Liquid renderer', () => {
    expect(() => renderWorkflowCommandTemplate('agent {{ missing }}', {})).toThrow();
    expect(renderWorkflowCommandTemplate('agent {{ prompt | default: "fallback" }}', {})).toBe('agent fallback');
  });
});
