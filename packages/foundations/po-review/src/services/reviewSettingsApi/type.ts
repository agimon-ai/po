import type { HostConfigService, WorkspaceConfigService } from '@agimon-ai/po-config';
import type { ModelTierService } from '@agimon-ai/po-core/modelTiers';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { ReviewSettingsRegistry } from '../reviewSettingsRegistry/type';

export interface ReviewSettingsMount {
  readonly scope: 'host' | 'workspace';
  readonly registry: () => ReviewSettingsRegistry | undefined;
  readonly host: () => HostConfigService | undefined;
  readonly workspace?: () => WorkspaceConfigService | undefined;
  readonly path: Path.Path;
  readonly fs: () => FileSystem | undefined;
  readonly modelTiers?: () => ModelTierService | undefined;
  readonly context: Pick<PoApiContext, 'requestApi' | 'configurationChanged' | 'onNotice'>;
}
