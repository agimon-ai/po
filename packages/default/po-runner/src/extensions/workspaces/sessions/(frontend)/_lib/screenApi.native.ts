import { api } from '../../../../../../generated/client.native';
import { RUN_ID_PARAM } from '../../../../../constants/webRunnerLog';
import { RUNNER_LOG_PARAMS, type RunnerOutputResponse } from '../../../../../types/webRunnerLog';

/** Finite native reads preserve raw terminal bytes and generation-based replacement detection. */
export async function readRunnerScreen(
  sessionId: string,
  runId: string,
  from: number,
  generation: string | undefined,
  signal: AbortSignal,
): Promise<RunnerOutputResponse> {
  const result = await api.session(sessionId).screenRead({
    params: { [RUN_ID_PARAM]: runId },
    query: {
      [RUNNER_LOG_PARAMS.from]: from,
      [RUNNER_LOG_PARAMS.generation]: generation,
    },
    signal,
  });
  if (!result.ok) throw new Error(result.error || 'The connection to this pane dropped.');
  return result.data;
}
export async function sendRunnerInput(sessionId: string, runId: string, text: string): Promise<void> {
  const result = await api.session(sessionId).input({ params: { [RUN_ID_PARAM]: runId }, body: { text } });
  // The hub's body rides along as the cause, so the panel can word it by its code.
  if (!result.ok) throw new Error(result.error || 'This runner is no longer accepting input.', { cause: result.data });
}
