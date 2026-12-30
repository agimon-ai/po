import type { PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Context } from 'effect';

import type { WakeSessionState } from './type';

/** The session root's id; its value key is shared so the root's own services can read it. */
export const WAKE_SESSION_ROOT_ID = '@agimon-ai/po-wake/session';

/** The same Effect key `defineRoot` builds for `WAKE_SESSION_ROOT_ID`. */
export const WakeSessionRoot = Context.Service<PoRootIdentity<typeof WAKE_SESSION_ROOT_ID>, WakeSessionState['value']>(
  WAKE_SESSION_ROOT_ID,
);
