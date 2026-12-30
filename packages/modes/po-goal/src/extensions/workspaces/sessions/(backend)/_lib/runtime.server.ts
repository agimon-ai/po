import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoPackageResource } from '@agimon-ai/po-core/serverPlugin';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import type { Path } from 'effect';

import type { GoalInvocation } from '../../../../../services/goalEffects';
import { createGoalServer, type GoalServer } from '../../../../../services/goalServer';
import { createSavedGoalsStore } from '../../../../../services/savedGoals';

export default function runtime(
  agent: PoHeadlessHostService,
  fs: FileSystem,
  path: Path.Path,
  packageResource?: PoPackageResource,
  invocation?: GoalInvocation,
  hostProcess?: PoHostProcessService,
): GoalServer {
  return createGoalServer(
    agent,
    path,
    undefined,
    createSavedGoalsStore(fs, agent.context.repoRoot, invocation),
    packageResource,
    invocation,
    hostProcess ? { fileSystem: fs, hostProcess } : undefined,
  );
}
