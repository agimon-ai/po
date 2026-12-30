import { poForbidden, PoProtocolError } from '@agimon-ai/po-contract';
import { Effect, Schema } from 'effect';

import type { HumanActor } from '../schemas/humanIdentity';
import { AccessEpochGuard, ParticipationStore, PeopleJournalStore } from '../services/collaborationStores/contracts';
import { MAX_DELIVERY_RETENTION_MS } from '../services/durableQueue';
import { postHumanMessage, prepareHumanShare, readPeopleJournalPage } from '../services/peopleOnlyJournal';
import { sha256 } from '../services/runtimeIdentity';
import type { DirectHarnessRuntime } from '../types/server/directHarnessRuntime';
import type { SessionCollaborationHandlers } from './headlessCollaboration';
import { sessionParticipation } from './sessionParticipation';

type Delivery = NonNullable<SessionCollaborationHandlers['delivery']>;
type Submit = Parameters<Delivery['submitArbitrated']>[0];
type Share = Parameters<Delivery['shareHumanMessageWithAssistant']>[0];

export function assistantPayloadDigest(sessionId: string, args: Submit) {
  return sha256(
    JSON.stringify([
      sessionId,
      args.clientRequestId,
      args.expiresAt,
      args.audienceRevision,
      args.participationRevision,
      'assistant',
      args.intent,
      args.intent === 'steer' ? args.targetOperationId : null,
      args.message,
      args.stagedIds,
      args.quotes.map((q) => [q.sourceJournal, q.sourceEventId, q.sourceAuthorId, q.excerptDigest]),
      ...('recipientIds' in args
        ? ['addressed', args.recipientIds, 'replyTo' in args ? (args.replyTo ?? null) : null]
        : []),
    ]),
  );
}

// One writer lease per session. Serialize competing journal and assistant claims across routes.
const claims = new WeakMap<object, Map<string, Promise<void>>>();
interface Lease {
  actorId: string;
  expiresAt: number;
  current: () => boolean;
}
const presence = new WeakMap<object, Map<string, Lease>>();
/** Read only resident leases, never start a session to determine presence. */
export function sessionPresentActors(runtime: object): string[] {
  const binding = sessionParticipation(runtime);
  const leases = binding && presence.get(binding);
  if (!leases) return [];
  const now = Date.now();
  const actors = new Set<string>();
  for (const [key, lease] of leases) {
    if (lease.expiresAt <= now || !lease.current()) leases.delete(key);
    else actors.add(lease.actorId);
  }
  return [...actors];
}
const leaseDuration = 30_000;
interface Route {
  actor: HumanActor;
  current(write: boolean): boolean;
  owner(): Promise<boolean>;
  audience?: (
    sessionId: string,
  ) => Promise<{ hostMode: 'personal' | 'team' | 'cloud'; grantActorIds?: readonly string[] }>;
  validateRecipients?: (sessionId: string, actorIds: readonly string[]) => Promise<boolean>;
  notifyAttention?: import('./headlessProtocolViews').ConnectionAccess['notifyAttention'];
}

/** Resolve a session-specific provider. No fallback to legacy assistant delivery. */
export function durableCollaboration(
  runtime: DirectHarnessRuntime,
  route: Route,
): SessionCollaborationHandlers | undefined {
  const binding = sessionParticipation(runtime);
  if (!binding) return undefined;
  const { controller, sessionId, stores } = binding;
  const actorId =
    route.actor.kind === 'host' ? 'host:owner' : JSON.stringify([route.actor.issuer, route.actor.subject]);
  const access = async (write: boolean, signal?: AbortSignal) => {
    const current = () => !signal?.aborted && route.current(write);
    if (!current()) throw poForbidden('Session access changed.');
    if (write) await binding.assertWritable();
    const accessEpoch = await Effect.runPromise(stores.epochs.current(sessionId, actorId));
    if (!current()) throw poForbidden('Session access changed.');
    return { sessionId, actorId, accessEpoch, current };
  };
  const actorKey = 'collaboration:' + actorId;
  const pending = claims.get(binding) ?? new Map<string, Promise<void>>();
  claims.set(binding, pending);
  const claim = async <T>(id: string, work: () => Promise<T>) => {
    const key = JSON.stringify([actorId, id]);
    const result = (pending.get(key) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    pending.set(key, tail);
    try {
      return await result;
    } finally {
      if (pending.get(key) === tail) pending.delete(key);
    }
  };
  const conflict = () => new PoProtocolError({ code: 'conflict', message: 'Delivery changed or expired.' });
  const lookup = async (args: { clientRequestId: string; expiresAt: number }) => {
    if (!runtime.lookupDeliveryReceipt) throw poForbidden('Delivery receipts unavailable.');
    return runtime.lookupDeliveryReceipt(
      { clientRequestId: args.clientRequestId, expiresAt: args.expiresAt },
      actorKey,
    );
  };
  const submit = (kind: 'prompt' | 'share', args: Submit | Share, signal?: AbortSignal) =>
    claim(args.clientRequestId, async () => {
      const grant = await access(true, signal);
      if (!runtime.submitArbitrated || !runtime.lookupDeliveryReceipt || grant.accessEpoch !== args.audienceRevision)
        throw poForbidden('Assistant delivery unavailable.');
      const validate = async () => {
        const doc = await Effect.runPromise(stores.participation.read(grant));
        const now = Date.now();
        if (
          !grant.current() ||
          !controller.isEnabled() ||
          doc.state !== 'on' ||
          doc.revision !== args.participationRevision ||
          !Number.isSafeInteger(args.expiresAt) ||
          args.expiresAt <= now ||
          args.expiresAt > now + MAX_DELIVERY_RETENTION_MS
        )
          throw conflict();
      };
      await validate();
      if (await Effect.runPromise(stores.journal.receipt(grant, args.clientRequestId))) throw conflict();
      let message: string;
      let targetOperationId: string | undefined;
      if ('intent' in args) {
        if (
          kind !== 'prompt' ||
          args.quotes.length ||
          args.stagedIds.length ||
          assistantPayloadDigest(sessionId, args) !== args.payloadDigest.toLowerCase()
        )
          throw conflict();
        if (args.intent === 'steer') {
          if (!args.targetOperationId) throw conflict();
          targetOperationId = args.targetOperationId;
        } else if (args.intent !== 'next_run') throw conflict();
        message = args.message;
      } else {
        if (kind !== 'share') throw conflict();
        message = await Effect.runPromise(
          prepareHumanShare(grant, args).pipe(
            Effect.provideService(AccessEpochGuard, stores.epochs),
            Effect.provideService(ParticipationStore, stores.participation),
            Effect.provideService(PeopleJournalStore, stores.journal),
          ),
        );
      }
      if (!message.trim() || message.trimStart().startsWith('/')) throw conflict();
      const result = await runtime.submitArbitrated(
        {
          clientRequestId: args.clientRequestId,
          expiresAt: args.expiresAt,
          payloadDigest: args.payloadDigest.toLowerCase(),
          message,
          targetOperationId,
        },
        actorKey,
        route.actor,
        validate,
      );
      if (!grant.current() || result.status !== 'admitted') throw conflict();
      await Effect.runPromise(
        stores.attention.record(grant, {
          journal: 'assistant',
          eventId: result.receiptId,
          recipientId: actorId,
          kind: 'mention',
        }),
      );
      return { status: 'admitted' as const, eventId: result.receiptId, expiresAt: result.expiresAt };
    });
  const leases = presence.get(binding) ?? new Map<string, Lease>();
  presence.set(binding, leases);
  const present = () => sessionPresentActors(runtime);
  const post: Delivery['postHumanMessage'] = async (args, { signal }) =>
    claim(args.clientRequestId, async () => {
      const grant = await access(true, signal);
      if (args.audienceRevision !== grant.accessEpoch) throw poForbidden('Session audience changed.');
      if ((await lookup(args)).status !== 'not_seen') throw conflict();
      return Effect.runPromise(
        postHumanMessage(grant, args).pipe(
          Effect.provideService(AccessEpochGuard, stores.epochs),
          Effect.provideService(PeopleJournalStore, stores.journal),
        ),
      );
    });
  const addressed = async <T extends { eventId: string }>(
    journal: 'assistant' | 'people_only',
    args: { recipientIds: string[]; replyTo?: string },
    signal: AbortSignal | undefined,
    deliver: () => Promise<T>,
  ) => {
    const grant = await access(true, signal);
    const attention = stores.attention;
    if (!attention || !route.validateRecipients) throw poForbidden('Addressing unavailable.');
    const reply = args.replyTo
      ? await Effect.runPromise(attention.author(grant, { journal, eventId: args.replyTo }))
      : undefined;
    const targets = [...new Set(reply ? [...args.recipientIds, reply] : args.recipientIds)];
    if (!targets.length || !(await route.validateRecipients(sessionId, targets)) || !grant.current())
      throw poForbidden('Recipient unavailable.');
    const receipt = await deliver();
    if (!grant.current() || !(await route.validateRecipients(sessionId, targets)))
      throw poForbidden('Session access changed.');
    for (const recipientId of targets)
      await Effect.runPromise(
        attention.record(grant, {
          journal,
          eventId: receipt.eventId,
          recipientId,
          kind: recipientId === reply ? 'reply' : 'mention',
        }),
      );
    // A transport failure cannot undo admission. Dispatchers own logging, deduplication and the final grant check.
    const notify = route.notifyAttention;
    if (notify && grant.current())
      await Promise.allSettled(
        targets
          .filter((id) => id !== actorId)
          .map(async (recipientId) =>
            notify({
              sessionId,
              eventId: receipt.eventId,
              recipientId,
              kind: recipientId === reply ? 'reply' : 'mention',
            }),
          ),
      );
    return receipt;
  };
  const unavailable = async (): Promise<never> => {
    throw new PoProtocolError({ code: 'not_found', message: 'This collaboration operation is unavailable.' });
  };
  return {
    summary: {
      async readSummary(_, { signal }) {
        const grant = await access(false, signal);
        if (!route.audience) return unavailable();
        const { hostMode, grantActorIds } = await route.audience(sessionId);
        const exposeGrants = hostMode === 'team' && grantActorIds && (await route.owner());
        if (!grant.current()) throw poForbidden('Session access changed.');
        const attention = stores.attention ? await Effect.runPromise(stores.attention.list(grant)) : [];
        if (!grant.current()) throw poForbidden('Session access changed.');
        const presentActorIds = present();
        return {
          hostMode,
          ...(exposeGrants ? { grantActorIds: [...grantActorIds] } : {}),
          activeActorIds: [...presentActorIds],
          presentActorIds,
          attention: [...attention],
        };
      },
    },
    data: {
      async readRoom(_, { signal }) {
        const grant = await access(false, signal);
        const doc = await Effect.runPromise(stores.participation.read(grant));
        const canOwnSession = await route.owner();
        if (!grant.current()) throw poForbidden('Session access changed.');
        return {
          state: doc.state,
          participationRevision: doc.revision,
          audienceRevision: grant.accessEpoch,
          actorId,
          canInteract: route.current(true),
          canOwnSession,
        };
      },
      async stageHumanAttachment({ fileName, mediaType, base64 }, { signal }) {
        const grant = await access(true, signal);
        if (
          /[/\\\p{Cc}]/u.test(fileName) ||
          fileName === '.' ||
          fileName === '..' ||
          !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(mediaType) ||
          base64.length > 1398104
        )
          throw poForbidden('Invalid private attachment.');
        const bytes = Schema.decodeUnknownSync(Schema.Uint8ArrayFromBase64)(base64);
        if (!bytes.length || bytes.length > 1048576) throw poForbidden('Invalid private attachment size.');
        const { stagedId, expiresAt } = await Effect.runPromise(
          stores.staging.stage(grant, { fileName, mediaType, bytes, destination: 'people_only' }),
        );
        return { stagedId, expiresAt };
      },
      async cancelHumanAttachment({ stagedId }, { signal }) {
        const grant = await access(true, signal);
        await Effect.runPromise(stores.staging.cancel(grant, stagedId));
        return { ok: true };
      },
      async readHumanAttachment({ attachmentId }, { signal }) {
        const grant = await access(false, signal);
        const { fileName, mediaType, bytes } = await Effect.runPromise(stores.attachments.read(grant, attachmentId));
        if (!grant.current()) throw poForbidden('Session access changed.');
        return { fileName, mediaType, base64: Schema.encodeSync(Schema.Uint8ArrayFromBase64)(bytes) };
      },
    },
    room: {
      async setAssistantParticipation(args, { signal }) {
        const grant = await access(true, signal);
        const { state, revision } = await controller.set(
          grant,
          args.expectedRevision,
          args.state,
          async () => {
            if (args.state === 'off') {
              if (!(await route.owner()) || !grant.current()) throw poForbidden('Session ownership required.');
              const parked = await runtime.parkAssistantInputs?.();
              const { operation, queue } = await runtime.readLifecycle();
              return { operation, queue: [...queue, ...(parked ?? []).map((id) => ({ id }))] };
            }
            return runtime.readLifecycle();
          },
          () => route.owner(),
        );
        return { state, revision };
      },
      async readPeopleJournalPage(args, { signal }) {
        const grant = await access(false, signal);
        const result = await Effect.runPromise(
          readPeopleJournalPage(grant, args).pipe(
            Effect.provideService(AccessEpochGuard, stores.epochs),
            Effect.provideService(PeopleJournalStore, stores.journal),
          ),
        );
        if (!grant.current()) throw poForbidden('Session access changed.');
        return result;
      },
      async lookupMessageWindow(args, { signal }) {
        const grant = await access(false, signal);
        if (!stores.attention) return unavailable();
        const result = await Effect.runPromise(
          Effect.match(stores.attention.lookupMessageWindow(grant, args), {
            onSuccess: (window) => window,
            onFailure: (error) => error,
          }),
        );
        if (!grant.current()) throw poForbidden('Session access changed.');
        if ('code' in result) {
          if (result.code === 'not_found') return unavailable();
          if (result.code === 'forbidden' || result.code === 'access_revoked')
            throw poForbidden('Session access changed.');
          throw result;
        }
        if (
          result.journal !== args.journal ||
          result.eventIds.length > args.limit ||
          !result.eventIds.includes(args.eventId)
        )
          throw poForbidden('Invalid message window.');
        if (result.journal === 'assistant') {
          const resolve = runtime.placedDeliveryEntry?.bind(runtime);
          if (!resolve) return unavailable();
          const eventIds: string[] = [];
          for (const id of result.eventIds) {
            const entry = await resolve(id);
            if (!grant.current()) throw poForbidden('Session access changed.');
            if (!entry && id === args.eventId) return unavailable();
            if (entry) eventIds.push(entry);
          }
          return { journal: result.journal, eventIds };
        }
        return { journal: result.journal, eventIds: [...result.eventIds] };
      },
      decideApproval: unavailable,
      async updateReadWatermark(args, { signal }) {
        if (!stores.attention) return unavailable();
        await Effect.runPromise(stores.attention.updateReadWatermark(await access(true, signal), args));
        return { ok: true };
      },
      async ackMention(args, { signal }) {
        if (!stores.attention) return unavailable();
        await Effect.runPromise(stores.attention.ackMention(await access(true, signal), args));
        return { ok: true };
      },
      async heartbeatPresenceLease({ leaseId }, { signal }) {
        await access(true, signal);
        present();
        const expiresAt = Date.now() + leaseDuration;
        const key = JSON.stringify([actorId, leaseId]);
        if (!leases.has(key) && [...leases.values()].filter((lease) => lease.actorId === actorId).length >= 16)
          throw conflict();
        leases.set(key, { actorId, expiresAt, current: () => route.current(true) });
        return { expiresAt };
      },
    },
    addressed: {
      postHumanMessage: (args, call) => addressed('people_only', args, call.signal, async () => post(args, call)),
      submitArbitrated: (args, call) =>
        addressed('assistant', args, call.signal, () => submit('prompt', args, call.signal)),
    },
    delivery: {
      postHumanMessage: post,
      async lookupReceipt(args, { signal }) {
        return claim(args.clientRequestId, async () => {
          const grant = await access(false, signal);
          const assistant = await lookup(args);
          const human = await Effect.runPromise(stores.journal.receipt(grant, args.clientRequestId));
          if (!grant.current()) throw poForbidden('Session access changed.');
          if (human && assistant.status === 'admitted') throw conflict();
          const receipt =
            human ??
            (assistant.status === 'admitted'
              ? { eventId: assistant.receiptId, expiresAt: assistant.expiresAt }
              : undefined);
          if (!receipt)
            return { status: assistant.status === 'not_seen' ? ('not_seen' as const) : ('expired' as const) };
          if (!Number.isSafeInteger(receipt.expiresAt) || Date.now() >= receipt.expiresAt)
            return { status: 'expired' as const };
          return { status: 'admitted' as const, eventId: receipt.eventId, expiresAt: receipt.expiresAt };
        });
      },
      submitArbitrated: (args, { signal }) => submit('prompt', args, signal),
      async mutateQueued({ queueId, action }, { signal }) {
        const grant = await access(true, signal);
        const author = async () => (await runtime.ownsQueued?.(route.actor, queueId)) === true && grant.current();
        if (action === 'reauthorize') {
          const doc = await Effect.runPromise(stores.participation.read(grant));
          await controller.reauthorize(grant, queueId, doc.revision, author);
        } else {
          if (!(await author()) && !(await route.owner())) throw poForbidden('Waiting message unavailable.');
          if (!grant.current()) throw poForbidden('Session access changed.');
          if ((await runtime.removeQueued(queueId)) !== 'removed')
            throw new PoProtocolError({ code: 'conflict', message: 'Waiting message changed.' });
        }
        return { ok: true };
      },
      async abortScoped(args, { signal }) {
        const grant = await access(true, signal);
        const { operation } = await runtime.readLifecycle();
        if (args.scope === 'operation') {
          if (
            operation?.id !== args.targetOperationId ||
            (!(await runtime.ownsOperation?.(route.actor, args.targetOperationId)) && !(await route.owner()))
          )
            throw poForbidden('Run author or session owner required.');
        } else if (!(await route.owner())) throw poForbidden('Session ownership required.');
        if (!grant.current()) throw poForbidden('Session access changed.');
        if (operation) await runtime.abort(operation.id);
        if (args.scope === 'all' && runtime.settingsSwitch) {
          if (!(await route.owner()) || !grant.current()) throw poForbidden('Session ownership required.');
          runtime.settingsSwitch.cancel();
        }
        return { ok: true };
      },
      shareHumanMessageWithAssistant: (args, { signal }) => submit('share', args, signal),
    },
  };
}
