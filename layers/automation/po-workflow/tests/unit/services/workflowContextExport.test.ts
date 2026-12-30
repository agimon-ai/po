import { describe, expect, it } from 'vitest';

import type { WorkflowRepairRecord } from '../../../src/schemas/workflowEngine';
import { renderWorkflowContext } from '../../../src/services/workflowContextExport';

const repair = (repairId: string, overrides: Partial<WorkflowRepairRecord> = {}): WorkflowRepairRecord => ({
  createdAt: '2026-11-18T00:00:00.000Z',
  fixCycle: Number(repairId),
  issueFile: `issues/${repairId}/issue.md`,
  jobs: [],
  repairId,
  restartFrom: 'build',
  schemaVersion: 1,
  scopeJobs: ['build', 'test'],
  status: 'pending',
  updatedAt: '2026-11-18T00:00:00.000Z',
  verificationJob: 'verify',
  ...overrides,
});

describe('renderWorkflowContext', () => {
  it('renders nothing for a run without a prompt, repairs or proceeds', () => {
    expect(renderWorkflowContext({ prompt: undefined, proceeds: [], repairs: [] })).toBe('');
  });

  it('renders only the prompt when no repair exists', () => {
    expect(renderWorkflowContext({ prompt: 'Ship it', proceeds: [], repairs: [] })).toBe('Ship it');
  });

  it('renders each repair with its own proceed notes after the prompt', () => {
    const rendered = renderWorkflowContext({
      prompt: 'Ship it',
      proceeds: [
        { repairId: '2', from: 'test', to: 'deploy', skipped: ['lint'] },
        { repairId: '1', from: 'build', to: 'verify', skipped: [] },
      ],
      repairs: [repair('1', { status: 'resolved' }), repair('2', { scopeJobs: [] })],
    });

    expect(rendered).toBe(
      [
        'Ship it',
        [
          '---',
          '## Repair 1 (cycle 1)',
          '- Issue: issues/1/issue.md',
          '- Repair: issues/1/repair.json',
          '- Status: resolved',
          '- Restart from: build',
          '- Verifier: verify',
          '- Scope: build -> test',
          '- Proceeded: "build" -> "verify" (repair 1, skipped: (none))',
        ].join('\n'),
        [
          '---',
          '## Repair 2 (cycle 2)',
          '- Issue: issues/2/issue.md',
          '- Repair: issues/2/repair.json',
          '- Status: pending',
          '- Restart from: build',
          '- Verifier: verify',
          '- Scope: (none)',
          '- Proceeded: "test" -> "deploy" (repair 2, skipped: lint)',
        ].join('\n'),
      ].join('\n\n'),
    );
  });

  it('omits the prompt block when only repairs exist', () => {
    expect(renderWorkflowContext({ prompt: '', proceeds: [], repairs: [repair('3')] })).toMatch(/^---\n## Repair 3/);
  });
});
