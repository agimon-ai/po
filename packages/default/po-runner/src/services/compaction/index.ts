import { COMPACTION_RUNNERS_MARKER } from '../../constants/compaction';
import type { RunnerRecord } from '../../types/runnerRegistry';

export interface RunnerCompactionDependencies {
  getSessionId(): string | undefined | Promise<string | undefined>;
  listBySession(sessionId: string): Promise<RunnerRecord[]>;
}

export function activeRunnerRecovery(active: readonly RunnerRecord[]): string {
  if (active.length === 0) return '';
  const runners = active.flatMap((record) => [
    `- ${record.name} (${record.id}), log: ${record.logPath}`,
    `  Check: po-runner status ${record.id}`,
    `  Stream: po-runner logs ${record.id} --follow`,
  ]);
  return [
    COMPACTION_RUNNERS_MARKER,
    ...runners,
    'Use these CLI commands to inspect existing runners before launching another command.',
  ].join('\n');
}

export function appendActiveRunnersToSummary(summary: string, active: readonly RunnerRecord[]): string {
  if (active.length === 0 || summary.includes(COMPACTION_RUNNERS_MARKER)) return summary;
  return [summary, '', activeRunnerRecovery(active)].join('\n');
}
