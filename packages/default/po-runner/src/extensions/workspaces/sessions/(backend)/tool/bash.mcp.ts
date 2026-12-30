import { defineMcpTool, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { RUNNER_SERVER_SCOPE_SERVICE, type RunnerServerScope } from '../_lib/serverRoot';

const pollHint = (id: string): string =>
  `You will not be notified when this runner ends. Check it with \`po-runner status ${id}\` and read output with \`po-runner logs ${id} --lines 100\`, both through this tool, until State is completed.`;

export default defineMcpTool((context: PoMcpPluginContext) => {
  const scope = context.services.get<RunnerServerScope>(RUNNER_SERVER_SCOPE_SERVICE);
  if (!scope) throw new Error('Runner session service is unavailable.');
  return {
    ...scope.remoteTool,
    description:
      "Run an array of shell commands (bash, terminal, CLI) in the Po session's repository on the host machine, not on your local machine. Use a one-item array for one command. Commands run in order and stop on first failure. Only the last command may be interactive. Do not pipe or redirect output to a file, head, or tail: full logs are saved automatically and returned output is bounded. Commands queued for host capacity and long-running commands return a sequence id. No completion notice reaches you, so check with `po-runner status <id>` and `po-runner logs <id> --lines 100` instead of relaunching.",
    async execute(toolCallId, parameters, signal, onUpdate, execution) {
      const result = await scope.remoteTool.execute(
        toolCallId,
        parameters,
        AbortSignal.any([context.signal, signal ?? context.signal]),
        onUpdate,
        execution,
      );
      const details = result.details as { promoted?: unknown; id?: unknown } | undefined;
      if (details?.promoted !== true || typeof details.id !== 'string') return result;
      return { ...result, content: [...result.content, { type: 'text', text: pollHint(details.id) }] };
    },
  };
});
