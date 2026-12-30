import { Dialog } from '@agimon-ai/po-web-components';

import type { SubagentCatalogAgent } from '../../../../../types/webSubagents';
import { launchAgent } from '../_lib/catalog';
import { expectLaunchRun } from '../_lib/subagentsStore';
import { AgentLauncherView } from './AgentLauncherView';

export function LaunchAgentDialog({
  sessionId,
  openId,
  agent,
  agents,
  loading,
  warning,
  onRetry,
  onSource,
  cwd,
  models,
  fork: initialFork,
  initialTask,
  onClose,
  onLaunched,
}: {
  sessionId: string;
  openId?: number;
  agent?: SubagentCatalogAgent;
  agents?: readonly SubagentCatalogAgent[];
  loading?: boolean;
  warning?: string;
  onRetry?: () => void;
  onSource?: (agent: SubagentCatalogAgent) => (() => void) | undefined;
  cwd: string;
  models: readonly string[];
  fork?: boolean;
  initialTask: string;
  onClose: () => void;
  onLaunched: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AgentLauncherView
        key={openId}
        agents={agents ?? (agent ? [agent] : [])}
        models={models}
        initialSelected={agent?.name}
        initialTask={initialTask}
        initialFork={initialFork}
        loading={loading}
        warning={warning}
        cwd={cwd}
        onRetry={onRetry}
        onSource={onSource}
        onClose={onClose}
        onLaunch={async (request) => {
          const runId = await launchAgent(sessionId, request);
          expectLaunchRun(sessionId, runId);
          onLaunched();
        }}
      />
    </Dialog>
  );
}
