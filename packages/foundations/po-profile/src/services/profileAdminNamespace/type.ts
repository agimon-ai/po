import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoLangService } from '@agimon-ai/po-core/locale';

import type { ManagementRevisions } from '../../types/profileManagement';
import type { ProfileAdmin } from '../profileAdmin/type';
import type { ManagementInput } from '../profileManagement/type';

export interface ProfileAdminNamespaceOptions {
  /** Owning session. A run from another session is refused. */
  readonly sessionId: string;
  readonly workspaceInput?: (signal: AbortSignal) => Promise<ManagementInput>;
  readonly translate?: (key: string, fallback: string, vars?: Parameters<PoLangService['t']>[3]) => string;
  readonly agent: PoHeadlessHostService;
  /** The host's administration, read per call so a reloaded host's replacement is the one used. */
  readonly admin: () => ProfileAdmin | undefined;
}

/** What a replayed delete carries from its review: the revisions the person was shown. */
export interface ProfileDeleteReview {
  readonly name: string;
  readonly revisions: ManagementRevisions;
}
