import {
  poForbidden,
  PoProtocolError,
  type PoCall,
  type PoImplementation,
  type PoServeSelf,
} from '@agimon-ai/po-contract';

import {
  PoSessionCollaborationContract,
  PoSessionCollaborationDataContract,
  PoSessionCollaborationSummaryContract,
  PoSessionCollaborationDeliveryContract,
  PoSessionCollaborationAddressedContract,
  PoSessionConsultContract,
} from '../exports/sessionProtocol';
import type { HumanActor } from '../schemas/humanIdentity';
import { durableCollaboration } from './durableCollaboration';
import type { HeadlessServeContext, Principal } from './headlessProtocolViews';
import { nodeConsult, type NodeConsultProvider } from './nodeConsult';
import { sessionParticipation } from './sessionParticipation';

interface CollaborationPrincipal {
  readonly sessionId: string;
  readonly humanActor: HumanActor;
  readonly canOwnSession: boolean;
  readonly canHostOwner: boolean;
}

/** Providers recheck actor-specific grants, epochs and record ownership at commit. */
export interface SessionCollaborationHandlers {
  readonly durable?: true;
  readonly nodeConsult?: NodeConsultProvider;
  readonly room?: PoImplementation<typeof PoSessionCollaborationContract, CollaborationPrincipal>;
  readonly data?: PoImplementation<typeof PoSessionCollaborationDataContract, CollaborationPrincipal>;
  readonly summary?: PoImplementation<typeof PoSessionCollaborationSummaryContract, CollaborationPrincipal>;
  readonly delivery?: PoImplementation<typeof PoSessionCollaborationDeliveryContract, CollaborationPrincipal>;
  readonly addressed?: PoImplementation<typeof PoSessionCollaborationAddressedContract, CollaborationPrincipal>;
  readonly consult?: PoImplementation<typeof PoSessionConsultContract, CollaborationPrincipal>;
}

/** Bind only the people journal. A federation participant cannot reach assistant delivery or room controls. */
export function remoteSessionChat(
  hub: HeadlessServeContext['hub'],
  sessionId: string,
  actor: Extract<HumanActor, { kind: 'member' }>,
  current: (write: boolean) => boolean,
  signal: AbortSignal,
) {
  const session = hub.session(sessionId);
  if (!session || session.host.agentSession || !current(false)) return undefined;
  const runtime = session.host.runtime;
  if (sessionParticipation(runtime)?.sessionId !== sessionId) return undefined;
  const handlers = durableCollaboration(runtime, {
    actor,
    current: (write) => !signal.aborted && hub.session(sessionId)?.host.runtime === runtime && current(write),
    owner: async () => false,
  });
  const { room, data, delivery } = handlers ?? {};
  if (!room || !data || !delivery) return undefined;
  const call = { signal, principal: { sessionId, humanActor: actor, canOwnSession: false, canHostOwner: false } };
  return {
    readRoom: () => data.readRoom({}, call),
    readPeopleJournalPage: (args: Parameters<typeof room.readPeopleJournalPage>[0]) =>
      room.readPeopleJournalPage(args, call),
    readHumanAttachment: (args: Parameters<typeof data.readHumanAttachment>[0]) => data.readHumanAttachment(args, call),
    postHumanMessage: (args: Parameters<typeof delivery.postHumanMessage>[0]) => delivery.postHumanMessage(args, call),
  };
}

export function serveHeadlessCollaboration({ server, hub, connectionOf, reachable }: HeadlessServeContext): void {
  function bind<K extends keyof SessionCollaborationHandlers>(
    key: K,
    sessionId: string,
    principal: Principal,
    self: PoServeSelf,
  ) {
    const connection = connectionOf(principal);
    if (connection.accountRelay && (key === 'consult' || !connection.collaboration?.durable))
      throw poForbidden('This connection may not make that call.');
    if (
      (key === 'data' || key === 'summary' || key === 'addressed') &&
      (connection.cloudChat || !connection.collaboration?.durable)
    )
      throw poForbidden('Room data requires an authoritative connection.');
    const session = hub.session(sessionId);
    if (!session || !reachable(connection, sessionId)) throw poForbidden('Session unavailable.');
    if (session.host.agentSession)
      throw poForbidden(
        'unsupported_on_mirrored_route: connect to the authoritative host for collaboration and receipts.',
      );
    const actor = connection.humanActor;
    let durable =
      actor && connection.collaboration?.durable
        ? durableCollaboration(session.host.runtime, {
            actor,
            audience: connection.collaborationAudience,
            validateRecipients: connection.validateRecipients,
            notifyAttention: connection.notifyAttention,
            current: (write) =>
              reachable(connection, sessionId) &&
              hub.session(sessionId)?.host === session.host &&
              (!write || connection.authorizeInteract(sessionId)),
            owner: async () => (await connection.authorizeSessionOwner?.(sessionId)) === true,
          })
        : undefined;
    if (key === 'consult' && durable && connection.collaboration?.nodeConsult) {
      const runtime = session.host.runtime;
      const consult = nodeConsult(runtime, connection.collaboration.nodeConsult, {
        current: (write) =>
          reachable(connection, sessionId) &&
          hub.session(sessionId)?.host === session.host &&
          session.host.runtime === runtime &&
          !session.host.agentSession &&
          (!write || connection.authorizeInteract(sessionId)),
        owner: async () => (await connection.authorizeSessionOwner?.(sessionId)) === true,
        node: async () => {
          const mode = (await connection.collaborationAudience?.(sessionId))?.hostMode;
          return mode === 'personal' || mode === 'team';
        },
      });
      durable = { ...durable, consult };
    }
    const handlers = connection.collaboration?.[key] ?? durable?.[key];
    if (!handlers)
      throw new PoProtocolError({ code: 'not_found', message: 'Collaboration is unavailable on this route.' });
    const { humanActor } = connection;
    if (!humanActor) throw poForbidden('Verified human identity required.');
    self.subscribe(() => connection.trackSession(sessionId));
    const guard = <A, R>(
      handler: (args: A, call: PoCall<CollaborationPrincipal>) => Promise<R>,
      access: 'read' | 'approval' | 'interact' | 'own' | ((args: A) => boolean) = 'interact',
    ) => {
      if (typeof handler !== 'function')
        throw new PoProtocolError({ code: 'not_found', message: 'Incomplete sidecar.' });
      return async (args: A, { signal }: PoCall<Principal>): Promise<R> => {
        const check = () => {
          if (
            signal?.aborted ||
            !reachable(connection, sessionId) ||
            hub.session(sessionId)?.host !== session.host ||
            session.host.agentSession
          )
            throw poForbidden('Session unavailable.');
          if (access === 'approval' && connection.accountRelay) {
            if (!connection.accountRelayApproval?.(sessionId)) throw poForbidden('Approval unavailable.');
          } else if (access !== 'read' && !connection.authorizeInteract(sessionId))
            throw poForbidden('Interaction required.');
        };
        check();
        const [own, host] = await Promise.all([
          connection.authorizeSessionOwner?.(sessionId),
          connection.authorizeHostOwner?.(),
        ]);
        check();
        if ((access === 'own' || (typeof access === 'function' && access(args))) && own !== true)
          throw poForbidden('Session ownership required.');
        return handler(args, {
          signal,
          principal: { sessionId, humanActor, canOwnSession: own === true, canHostOwner: host === true },
        });
      };
    };
    const decideApproval: NonNullable<SessionCollaborationHandlers['room']>['decideApproval'] = async (
      { approvalId, expectedRevision, decision },
      { principal, signal },
    ) => {
      const runtime = session.host.runtime;
      const binding = sessionParticipation(runtime);
      const decide = binding?.decide;
      if (!binding || !decide || binding.sessionId !== sessionId || (decision !== 'approve' && decision !== 'deny'))
        throw poForbidden('Approval decision unavailable.');
      const hostOwner = principal.canHostOwner;
      if (humanActor.kind === 'host' && !hostOwner) throw poForbidden('Host ownership required.');
      await decide(approvalId, expectedRevision, decision, {
        actor: humanActor,
        hostOwner,
        async recheck(id) {
          if (id !== sessionId) return false;
          await binding.assertWritable();
          if (hostOwner && (await connection.authorizeHostOwner?.()) !== true) return false;
          return (
            !signal?.aborted &&
            binding.decide === decide &&
            reachable(connection, sessionId) &&
            hub.session(sessionId)?.host === session.host &&
            session.host.runtime === runtime &&
            !session.host.agentSession &&
            (connection.accountRelay
              ? connection.accountRelayApproval?.(sessionId) === true
              : connection.authorizeInteract(sessionId))
          );
        },
      });
      return { ok: true };
    };
    return { handlers, guard, decideApproval };
  }

  // Explicit bindings also form the linked chat allowlist, separate from legacy po.session.
  server.serve(PoSessionCollaborationSummaryContract, ({ sessionId }, principal, self) => {
    const { handlers, guard } = bind('summary', sessionId, principal, self);
    return { readSummary: guard(handlers.readSummary, 'read') };
  });
  server.serve(PoSessionCollaborationDataContract, ({ sessionId }, principal, self) => {
    const { handlers, guard } = bind('data', sessionId, principal, self);
    return {
      readRoom: guard(handlers.readRoom, 'read'),
      stageHumanAttachment: guard(handlers.stageHumanAttachment),
      cancelHumanAttachment: guard(handlers.cancelHumanAttachment),
      readHumanAttachment: guard(handlers.readHumanAttachment, 'read'),
    };
  });
  server.serve(PoSessionCollaborationContract, ({ sessionId }, principal, self) => {
    const { handlers, guard, decideApproval } = bind('room', sessionId, principal, self);
    return {
      setAssistantParticipation: guard(handlers.setAssistantParticipation, 'own'),
      readPeopleJournalPage: guard(handlers.readPeopleJournalPage, 'read'),
      lookupMessageWindow: guard(handlers.lookupMessageWindow, 'read'),
      decideApproval: guard(
        connectionOf(principal).collaboration?.durable ? decideApproval : handlers.decideApproval,
        'approval',
      ),
      updateReadWatermark: guard(handlers.updateReadWatermark),
      ackMention: guard(handlers.ackMention),
      heartbeatPresenceLease: guard(handlers.heartbeatPresenceLease),
    };
  });
  server.serve(PoSessionCollaborationAddressedContract, ({ sessionId }, principal, self) => {
    const { handlers, guard } = bind('addressed', sessionId, principal, self);
    return { postHumanMessage: guard(handlers.postHumanMessage), submitArbitrated: guard(handlers.submitArbitrated) };
  });
  server.serve(PoSessionCollaborationDeliveryContract, ({ sessionId }, principal, self) => {
    const { handlers, guard } = bind('delivery', sessionId, principal, self);
    return {
      postHumanMessage: guard(handlers.postHumanMessage),
      submitArbitrated: guard(handlers.submitArbitrated),
      mutateQueued: guard(handlers.mutateQueued),
      abortScoped: guard(handlers.abortScoped, (args) => args.scope === 'all'),
      shareHumanMessageWithAssistant: guard(handlers.shareHumanMessageWithAssistant),
      lookupReceipt: guard(handlers.lookupReceipt, 'read'),
    };
  });
  server.serve(PoSessionConsultContract, ({ sessionId }, principal, self) => {
    const { handlers, guard } = bind('consult', sessionId, principal, self);
    return {
      consultProfileOnce: guard(handlers.consultProfileOnce),
      cancelConsult: guard(handlers.cancelConsult),
      lookupConsultReceipt: guard(handlers.lookupConsultReceipt, 'read'),
    };
  });
}
