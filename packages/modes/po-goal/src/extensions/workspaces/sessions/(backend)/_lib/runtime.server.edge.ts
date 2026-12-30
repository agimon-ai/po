import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoPackageResource } from '@agimon-ai/po-core/serverPlugin';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import type { Path } from 'effect';

import type { GoalInvocation } from '../../../../../services/goalEffects';
import { createGoalServer, type GoalServer } from '../../../../../services/goalServer';
import { GoalHistoryService } from '../../../../../services/history';
import { GoalHistoryStore } from '../../../../../services/historyStore/index.edge';
import { createSavedGoalsStore } from '../../../../../services/savedGoals';

export default function runtime(
  agent: PoHeadlessHostService,
  fs: FileSystem,
  path: Path.Path,
  packageResource?: PoPackageResource,
  invocation?: GoalInvocation,
  _hostProcess?: PoHostProcessService,
): GoalServer {
  return createGoalServer(
    agent,
    path,
    new GoalHistoryService(new GoalHistoryStore(path, fs, agent.context.sessionId, undefined, invocation), invocation),
    createSavedGoalsStore(fs, agent.context.repoRoot, invocation),
    packageResource,
    invocation,
  );
}
