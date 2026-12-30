import type { RunnerRecord } from '../../types/runnerRegistry';

/** The disk record's shape guard, shared by the registry and every reader of its files. */
export function isRunnerRecord(value: unknown): value is RunnerRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<RunnerRecord>;
  return (
    typeof record.id === 'string' &&
    typeof record.name === 'string' &&
    typeof record.pid === 'number' &&
    typeof record.command === 'string' &&
    typeof record.cwd === 'string' &&
    typeof record.logPath === 'string' &&
    typeof record.sessionId === 'string' &&
    typeof record.startedAt === 'string' &&
    (record.state === 'running' || record.state === 'completed') &&
    typeof record.promoted === 'boolean' &&
    (record.wakePending === undefined || typeof record.wakePending === 'boolean') &&
    (record.backend === 'rmux' || record.backend === 'tmux' || record.backend === 'native')
  );
}

/** What the agent reads when a runner it sent to the background exits. Shared by the Pi and server hosts. */
export function formatRunnerFinished(record: RunnerRecord): string {
  const outcome = record.exit?.reason ?? record.state;
  const code = record.exit?.code === null || record.exit?.code === undefined ? '' : `, exit code ${record.exit.code}`;
  return [
    `Background runner ${record.name} exited: ${outcome}${code}.`,
    `Runner ID: ${record.id}`,
    `Log: ${record.logPath}`,
    `Inspect: po-runner logs ${record.id}`,
  ].join('\n');
}

/** The one line the person sees in the transcript for the same exit. */
export function formatRunnerFinishedNotice(record: RunnerRecord): string {
  const reason = record.exit?.reason ?? record.state;
  const code = record.exit?.code === null || record.exit?.code === undefined ? '' : `exit ${record.exit.code}`;
  const outcome = reason === 'completed' ? code : [reason, code].filter(Boolean).join(', ');
  return `Background runner ${record.name} finished${outcome ? ` · ${outcome}` : ''}`;
}
/** Compact footer text. An absent value removes the group entirely. */
export function formatRunnerStatus(count: number): string | undefined {
  return count > 0 ? `Runners ${count} ●` : undefined;
}

export function formatRunnerFooterContribution(count: number): { fullText: string; compactText: string } | undefined {
  return count > 0 ? { fullText: `Runner ${count}`, compactText: `R${count}` } : undefined;
}
