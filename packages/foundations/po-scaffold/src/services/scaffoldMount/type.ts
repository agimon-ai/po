import type { PoServerHostService, PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { ScaffoldHostKind } from '../../types/apiRoutes';
import type { ScaffoldPerson } from '../../types/scaffold';
import type { ScaffoldLibrary, ScaffoldLibraryOptions } from '../scaffoldLibrary/type';

/** The level a mount runs at: its host context, and the scope its optional contracts resolve from. */
export interface ScaffoldMountPlugin {
  readonly path: Path.Path;
  readonly invocation?: ScaffoldLibraryOptions['invocation'];
  readonly host: Pick<PoServerHostService, 'context'>;
  readonly scope: Pick<PoServerScopeService, 'resolve'> | undefined;
}

export interface ScaffoldMountOptions {
  /** The repository whose `.po/scaffolds` holds workspace sets; absent above workspace scope. */
  readonly workspaceRoot?: string;
  /** Stable workspace identifier for `workspace:<id>` tenancy; derived from workspaceRoot hash on local hosts. */
  readonly workspaceId?: string;
  /** The verified person hosted levels are resolved for. */
  readonly person?: ScaffoldPerson;
}

/** The template sets one mount sees, and what its host level is. */
export interface ScaffoldMount {
  readonly library: ScaffoldLibrary;
  readonly host: ScaffoldHostKind;
}
