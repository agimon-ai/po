import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, Result } from 'effect';
import { Check } from 'typebox/value';

import { InvalidVoiceApprovalBody } from '../../../../../../dataTypes/approvalRouteErrors';
import { VoiceApprovalAnswerSchema } from '../../../../../../schemas/apiContracts';
import approvalSessionRoot from '../../root.server';

export default defineRoute(
  Effect.gen(function* () {
    yield* approvalSessionRoot.tag;
    const invocation = yield* PoInvocation;
    return {
      basePath: 'approval',
      start: () => ({
        async fetch(...[request, member, transport]: Parameters<PoApiHandler['fetch']>) {
          if (new URL(request.url).pathname !== '/current') return new Response(null, { status: 404 });
          const authority = transport?.voiceAuthority;
          const actor = authority?.actor;
          if (
            typeof authority?.recheck !== 'function' ||
            !actor ||
            member ||
            request.headers.has('x-po-voice-actor') ||
            (actor.kind !== 'host' &&
              (actor.kind !== 'member' ||
                !actor.issuer ||
                !actor.subject ||
                !Number.isSafeInteger(actor.orgIncarnation) ||
                (actor.orgIncarnation ?? 0) < 1))
          ) {
            return Response.json(request.method === 'GET' ? null : { answered: false }, { status: 403 });
          }
          // Tool approvals are app-only; authorized GET reports no voice-answerable approval.
          if (request.method === 'GET') return Response.json(null);
          if (request.method !== 'POST') return new Response(null, { status: 405 });
          const decoded = await invocation.runExit(
            Effect.tryPromise({
              try: async (): Promise<unknown> => request.json(),
              catch: () => new InvalidVoiceApprovalBody(),
            }).pipe(Effect.withSpan('po_approval.voice_answer.decode')),
            { signal: request.signal },
          );
          if (Exit.isFailure(decoded)) {
            if (Cause.hasInterruptsOnly(decoded.cause)) throw new DOMException('Operation aborted', 'AbortError');
            if (!Cause.hasDies(decoded.cause) && Result.isSuccess(Cause.findError(decoded.cause))) {
              return Response.json({ error: 'Invalid approval answer' }, { status: 400 });
            }
            throw new Error('Approval answer could not be read.', { cause: decoded.cause });
          }
          const body = decoded.value;
          if (!Check(VoiceApprovalAnswerSchema, body)) return new Response(null, { status: 400 });
          // Tool approvals are app-only; Voice never decides pending approvals.
          return Response.json({ answered: false }, { status: 403 });
        },
        close() {},
      }),
    };
  }),
);
