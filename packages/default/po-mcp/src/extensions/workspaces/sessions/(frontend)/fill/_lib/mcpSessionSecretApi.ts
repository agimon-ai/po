import { t } from '@agimon-ai/po-core/web';

import { mcpSession } from '../../../../../../../generated/client';
import type { McpSupplySecretRequest } from '../../../../../../types/webMcp';

export type SupplySessionSecretResult = { ok: true } | { ok: false; error: string };

/**
 * Stores one `${vault:NAME}` secret the session reported missing. The session reconnects the
 * server itself; the answer carries the names only, never the value.
 */
export async function supplySessionSecret(
  sessionId: string,
  request: McpSupplySecretRequest,
): Promise<SupplySessionSecretResult> {
  const result = await mcpSession.session(sessionId).sessionSecret({ body: request });
  if (result.ok) return { ok: true };
  if (result.status === 0)
    return { ok: false, error: t('mcp.ui.theSessionIsUnreachable', 'The session is unreachable.') };
  return {
    ok: false,
    error: result.error === '' ? t('mcp.ui.poCouldNotSaveThatSecret', 'Po could not save that secret.') : result.error,
  };
}
