import type { PoApiContext } from '@agimon-ai/po-core/packageApi';

import type { ScaffoldHostKind } from '../../types/apiRoutes';
import type { ScaffoldSetScope } from '../../types/scaffold';
import type { ScaffoldLibrary } from '../scaffoldLibrary/type';

/** The library a mount sees for this request's caller, and the scope Settings changes land in there. */
export type ScaffoldSettingsMount = (
  context: PoApiContext,
  request: Request,
) => {
  readonly library: ScaffoldLibrary;
  readonly scope: ScaffoldSetScope;
  readonly host: ScaffoldHostKind;
};
