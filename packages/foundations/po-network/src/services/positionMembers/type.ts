import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { formatMessage } from '@agimon-ai/po-core/locale';

import type { PositionService } from '../positionService/type';

export interface PositionMembersOptions {
  readonly sessionId: string;
  readonly workspaceId?: string;
  /** Read per call: the host package that provides positions may reload. */
  readonly service: () => PositionService | undefined;
  readonly translate?: (key: string, fallback: string, vars?: Parameters<typeof formatMessage>[1]) => string;
}

/** Members the sessions namespace adds when this host keeps positions. */
export interface PositionMembers {
  readonly declarations: string;
  readonly access: NonNullable<NonNullable<PoCodemodeNamespace['access']>['members']>;
  readonly approval: NonNullable<PoCodemodeNamespace['approval']>;
  /** The caller has already proved that the run belongs to this session's main agent. */
  bind(run: { readonly approved: boolean; readonly check: () => void }): Record<string, unknown>;
}
