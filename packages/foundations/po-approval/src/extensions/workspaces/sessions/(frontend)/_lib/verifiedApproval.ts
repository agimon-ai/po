import type { WebPluginRuntime } from '@agimon-ai/po-core/web';

import type { VerifiedApproval } from '../../../../../schemas/verifiedApproval';
import type { ApprovalCardWire } from '../../../../../types/approvalActivity';

/** Declining needs no device check: it never lets anything run. */
export const needsDeviceCheck = (
  cards: readonly ApprovalCardWire[],
  id: string,
  method: string,
  decision: unknown,
): boolean =>
  method === 'decide' && decision === 'approve' && cards.find((card) => card.id === id)?.verifyDevice === true;

/** Same reply as the live method. The app asks for Face ID or a passkey while this request waits. */
export async function approveVerified(
  request: NonNullable<WebPluginRuntime['requestWithStepUp']>,
  input: VerifiedApproval,
): Promise<unknown> {
  const response = await request('/api/plugins/approval/approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const reply = (await response.json().catch(() => undefined)) as { ok?: unknown; error?: unknown } | undefined;
  if (typeof reply?.ok === 'boolean') return reply;
  return { ok: false, message: typeof reply?.error === 'string' ? reply.error : 'HTTP ' + response.status };
}
