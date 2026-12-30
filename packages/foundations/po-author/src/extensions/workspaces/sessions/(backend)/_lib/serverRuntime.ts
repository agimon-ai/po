import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Context } from 'effect';

import type { AuthorService } from '../../../../../services/authorService/type';

export interface AuthorServerScope {
  readonly api: PoApi;
  /** The service is the catalog with canvas types, so describe names each canvas's type and guide. */
  readonly catalog: AuthorService;
  /** Refuses a call that lands after the session is disposed. */
  readonly assertAlive: () => void;
  readonly service: AuthorService;
}

export interface AuthorServerRuntimeId {
  readonly _poAuthorServerRuntime: true;
}

/** The session's author runtime, private to this package's routed files. */
export const AuthorServerRuntime = Context.Service<AuthorServerRuntimeId, AuthorServerScope>(
  '@agimon-ai/po-author/session-runtime',
);
