import { readChildProcessContext, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';

const DISPATCHER_AGENT_NAME = 'agiflow-dispatcher';

export function resolveDispatcherParentSession(
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const childContext = readChildProcessContext(environment);
  return childContext?.parentSessionId ?? (environment[SUBAGENT_PARENT_SESSION_ENV]?.trim() || undefined);
}

export function isWorkflowDispatcherProcess(environment: Readonly<Record<string, string | undefined>>): boolean {
  const childContext = readChildProcessContext(environment);
  if (childContext?.mode === DISPATCHER_AGENT_NAME) return true;
  return (
    environment.PI_SUBAGENT_CHILD_AGENT === DISPATCHER_AGENT_NAME &&
    Boolean(environment[SUBAGENT_PARENT_SESSION_ENV]?.trim())
  );
}
