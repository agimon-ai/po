import { poApiCallerFrom, type PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { Check } from 'typebox/value';

import { ApprovalRequestError } from '../../dataTypes/approvalRootErrors';
import { VerifiedApprovalSchema } from '../../schemas/verifiedApproval';
import type { ApprovalRoot } from '../approvalRoot/type';

const respond = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const refuse = (message: string, status: number, code?: string) =>
  respond({ ok: false, message, ...(code === undefined ? {} : { code }) }, status);

/**
 * Approves one request that needs a device check. The check and the approval are one request, so no earlier check can
 * be used for another card. The host marks a remote caller verified only after its key signed a fresh challenge.
 */
export function createVerifiedApprovalApi(root: () => ApprovalRoot | undefined): PoApiHandler {
  return {
    async fetch(request) {
      if (new URL(request.url).pathname !== '/approve') return refuse('Not found.', 404);
      if (request.method !== 'POST') return refuse('Method not allowed.', 405);
      const caller = poApiCallerFrom(request.headers);
      if (
        !caller ||
        caller.via ||
        caller.accountRelay ||
        request.headers.has('x-po-voice-actor') ||
        // A computer only its owner uses leaves paired devices unmarked. A shared one refuses unknown devices earlier.
        (caller.locality === 'remote' && caller.access !== 'owner' && (caller.access || caller.principal))
      )
        return refuse('Only the owner of this host can decide this approval.', 403);
      if (caller.locality === 'remote' && caller.stepUp !== 'verified')
        return refuse('Verify your device before you approve this.', 403);
      const body: unknown = await request.json().catch(() => undefined);
      if (!Check(VerifiedApprovalSchema, body)) return refuse('Invalid approval.', 400);
      const queue = root();
      if (!queue) return refuse('Approvals are not available on this host.', 503, 'unavailable');
      try {
        if (!(await queue.open(body.sessionId)).some(({ id }) => id === body.id))
          return refuse('This approval is no longer here.', 404, 'gone');
        await queue.decide(body.id, body.revision, 'approve', undefined, {
          hostOwner: true,
          deviceVerified: true,
          channel: caller.locality === 'remote' && caller.deviceId ? 'phone' : 'web',
        });
        return respond({ ok: true });
      } catch (error) {
        if (!(error instanceof ApprovalRequestError)) return refuse('The approval could not be saved.', 503);
        return refuse(error.message, error.status ?? 409, error.code);
      }
    },
    close: () => undefined,
  };
}
