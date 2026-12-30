import type { WorkflowRepairRecord, WorkflowRunRecord } from '../../schemas/workflowEngine';

export interface WorkflowContextExportInput {
  readonly prompt: string | undefined;
  readonly proceeds: NonNullable<WorkflowRunRecord['proceeds']>;
  readonly repairs: readonly WorkflowRepairRecord[];
}

/**
 * The read-only context.md a run exports for its steps: the resolved prompt, then one block per repair with the
 * forward jumps it took. Empty when there is nothing to say, so a run without a prompt exports no file.
 */
export function renderWorkflowContext(input: WorkflowContextExportInput): string {
  const blocks = input.repairs.map((repair) => {
    const scope = repair.scopeJobs.length > 0 ? repair.scopeJobs.join(' -> ') : '(none)';
    const proceeds = input.proceeds
      .filter((proceed) => proceed.repairId === repair.repairId)
      .map((proceed) => {
        const skipped = proceed.skipped.length > 0 ? proceed.skipped.join(', ') : '(none)';
        return `- Proceeded: "${proceed.from}" -> "${proceed.to}" (repair ${proceed.repairId}, skipped: ${skipped})`;
      });
    return [
      '---',
      `## Repair ${repair.repairId} (cycle ${repair.fixCycle})`,
      `- Issue: ${repair.issueFile}`,
      `- Repair: issues/${repair.repairId}/repair.json`,
      `- Status: ${repair.status}`,
      `- Restart from: ${repair.restartFrom}`,
      `- Verifier: ${repair.verificationJob}`,
      `- Scope: ${scope}`,
      ...proceeds,
    ].join('\n');
  });
  return [input.prompt ?? '', ...blocks].filter((block) => block !== '').join('\n\n');
}
