import type { Shell } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import type { CommandStepRequest, StepExecution, StepExecutor, WorkflowDurableHost } from '../../workerBindings';

const OUTPUT_TAIL_LIMIT = 16_384;

/** Cloud commands always settle through po/shell, never the engine's native spawn fallback. */
export function createCloudWorkflowExecutor(
  shell: Pick<Shell, 'exec' | 'authorizeCommand'>,
  onOutput?: (text: string, stream: 'stdout' | 'stderr') => void,
  durable?: WorkflowDurableHost,
): StepExecutor {
  const refused = async (
    message = '403: untrusted-project commands require an isolated runner.',
  ): Promise<StepExecution> => ({
    completion: Promise.resolve({ error: new Error(message), outputTail: '' }),
    stop: async () => {},
  });
  const execute = async (request: CommandStepRequest): Promise<StepExecution> => {
    const { command, cwd } = request;
    if (request.interactive)
      return refused('This cloud host cannot run interactive CLI workflow steps. Select an in-process command.');
    if (command === undefined) return refused('This cloud workflow step has no shell command.');
    if (shell.authorizeCommand?.(command, cwd, 'workflow') !== true) return refused();
    const start = () => executeUntracked(request, command, cwd);
    return durable?.executeStep ? durable.executeStep(request, start) : start();
  };
  const executeUntracked = async (
    request: CommandStepRequest,
    command: string,
    cwd: string,
  ): Promise<StepExecution> => {
    const abort = new AbortController();
    let outputTail = '';
    const completion = (async () => {
      try {
        const result = await shell.exec(
          command,
          {
            cwd,
            env: { ...request.env },
            inheritEnv: false,
            ...(request.timeoutMs == null ? {} : { timeout: request.timeoutMs / 1000 }),
            onOutput: (chunk, _context, metadata) => {
              const text = String(chunk);
              outputTail = (outputTail + text).slice(-OUTPUT_TAIL_LIMIT);
              onOutput?.(text, metadata?.stream === 'stderr' ? 'stderr' : 'stdout');
            },
          },
          { ...BACKGROUND_CONTEXT, abortSignal: abort.signal },
        );
        if (!result.ok) return { error: new Error(result.error.message), outputTail };
        return { exitCode: result.value.exitCode, outputTail };
      } catch (error) {
        return { error: new Error(error instanceof Error ? error.message : String(error)), outputTail };
      }
    })();
    return { completion, stop: async () => abort.abort(new Error('Workflow step stopped.')) };
  };
  // Project scripts never enter the session shell, even if their text matches an approved command.
  return { command: execute, script: () => refused() };
}
