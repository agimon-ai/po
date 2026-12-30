import type { PoSessionDeliveryMetadata } from '@agimon-ai/po-session';

import { hasGroupRoutingMetadata, parseCandidateGroupIds } from '../sessionGroupBridge';
import type { SessionIntercomMessage } from './type';
import type {
  SessionGroupDeliveryAuthorizationOptions,
  SessionIntercom,
  SessionIntercomOptions,
  SessionIntercomSendRequest,
  SessionReportStatus,
} from './type';

const MESSAGE_KIND = 'session-message';
const REPORT_KIND = 'session-report';

async function metadataFor(
  options: SessionIntercomOptions,
  request: SessionIntercomSendRequest,
  reportStatus?: SessionReportStatus,
): Promise<PoSessionDeliveryMetadata> {
  const group = await options.groups.get(request.groupId);
  if (!group || !(await options.groups.canMessage(request.groupId, options.selfReference, request.targetReference)))
    throw new Error(`Session group '${request.groupId}' does not authorize this message.`);
  return {
    sourceReference: options.selfReference,
    targetReference: request.targetReference,
    groupId: request.groupId,
    groupRevision: String(group.revision),
    ...(request.correlationId === undefined ? {} : { correlationId: request.correlationId }),
    ...(reportStatus === undefined ? {} : { reportStatus }),
  };
}

/** The group IDs, among those given, whose current membership includes this session. */
async function groupMembership(
  options: SessionIntercomOptions,
  groupIds: readonly (string | undefined)[],
): Promise<ReadonlySet<string>> {
  const memberOf = new Set<string>();
  for (const groupId of new Set(groupIds)) {
    if (groupId === undefined) continue;
    if ((await options.groups.get(groupId))?.members.includes(options.selfReference) === true) memberOf.add(groupId);
  }
  return memberOf;
}

/** Agent-facing intercom operations. A composition may acquire this service without gaining session controls. */
export function createSessionIntercom(options: SessionIntercomOptions): SessionIntercom {
  const deliver = async (
    request: SessionIntercomSendRequest,
    kind: typeof MESSAGE_KIND | typeof REPORT_KIND,
    status?: SessionReportStatus,
  ): Promise<{ deliveryId: string }> => {
    const recipientKey = await options.directory.resolveDeliveryTarget(options.selfReference, request.targetReference);
    if (!recipientKey) throw new Error(`Session '${request.targetReference}' is not discoverable.`);
    const metadata = await metadataFor(options, request, status);
    return options.delivery.deliver({
      ...(request.deliveryId === undefined ? {} : { deliveryId: request.deliveryId }),
      recipientKey,
      kind,
      prompt: `[Session ${status === undefined ? 'message' : `report: ${status}`} from ${options.selfReference}] ${request.text}`,
      metadata,
    });
  };

  const intercom: SessionIntercom = {
    async discover() {
      const members = new Set(
        (await options.groups.groupsFor(options.selfReference))
          .flatMap((group) => group.members)
          .filter((reference) => reference !== options.selfReference),
      );
      return options.directory.discover(options.selfReference, members);
    },
    send: (request) => deliver(request, MESSAGE_KIND),
    report: (request) => deliver(request, REPORT_KIND, request.status),
    async messages() {
      const entries = (await options.delivery.inbox()).filter(
        (entry) => entry.kind === MESSAGE_KIND || entry.kind === REPORT_KIND,
      );
      const memberOf = await groupMembership(
        options,
        entries.map((entry) => entry.metadata.groupId),
      );
      return entries
        .filter((entry) => {
          const groupId = entry.metadata.groupId;
          return groupId !== undefined && memberOf.has(groupId);
        })
        .flatMap((entry): SessionIntercomMessage[] => {
          const sourceReference = entry.metadata.sourceReference;
          const targetReference = entry.metadata.targetReference;
          const groupId = entry.metadata.groupId;
          if (!sourceReference || !targetReference || !groupId) return [];
          const reportStatus = entry.metadata.reportStatus;
          return [
            {
              deliveryId: entry.deliveryId,
              sourceReference,
              targetReference,
              groupId,
              ...(entry.metadata.correlationId === undefined ? {} : { correlationId: entry.metadata.correlationId }),
              text: entry.prompt,
              ...(reportStatus === 'done' || reportStatus === 'blocked' || reportStatus === 'failed'
                ? { reportStatus }
                : {}),
              state: entry.state,
              consumed: entry.consumed,
            },
          ];
        });
    },
    async delivery(deliveryId) {
      const entry = await options.delivery.outbox(deliveryId);
      const groupId = entry?.metadata.groupId;
      return entry && groupId !== undefined && (await groupMembership(options, [groupId])).has(groupId)
        ? entry
        : undefined;
    },
  };
  return Object.freeze(intercom);
}

/** Builds the dynamic delivery check used before every send, retry, and recipient acceptance. */
export function createSessionGroupDeliveryAuthorizer(
  options: SessionGroupDeliveryAuthorizationOptions,
): (
  peerKey: string,
  metadata: PoSessionDeliveryMetadata | undefined,
  allowedGroupIds?: ReadonlySet<string>,
) => Promise<boolean> {
  return async (peerKey, metadata, allowedGroupIds) => {
    if (hasGroupRoutingMetadata(metadata)) {
      const sourceReference = metadata?.sourceReference;
      const targetReference = metadata?.targetReference;
      const candidates = parseCandidateGroupIds(metadata);
      if (!sourceReference || !targetReference || !candidates || candidates.length === 0) return false;
      const peerReference = options.peerReference(peerKey);
      if (!peerReference) return false;
      const directionMatches =
        (sourceReference === options.selfReference && targetReference === peerReference) ||
        (targetReference === options.selfReference && sourceReference === peerReference);
      if (!directionMatches) return false;
      const effective = allowedGroupIds ? candidates.filter((gid) => allowedGroupIds.has(gid)) : candidates;
      if (effective.length === 0) return false;
      for (const gid of effective) {
        if (await options.groups.canMessage(gid, sourceReference, targetReference)) return true;
      }
      return false;
    }
    return (await options.fallback?.(peerKey, metadata)) === true;
  };
}

export { PO_SESSION_INTERCOM_CONTRACT, PO_SESSION_INTERCOM_SERVICE } from './type';
export type {
  SessionGroupDeliveryAuthorizationOptions,
  SessionIntercom,
  SessionIntercomMessage,
  SessionIntercomOptions,
  SessionIntercomSendRequest,
  SessionReportStatus,
} from './type';
