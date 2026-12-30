import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';

import type { TaskStoreOptions } from '../taskStore';

export interface TaskRecoveryInput extends Pick<TaskStoreOptions, 'path' | 'fileSystem' | 'homeDirectory'> {
  readonly sessions?: Pick<PoHubSessionService, 'scopes' | 'isLive'>;
}
