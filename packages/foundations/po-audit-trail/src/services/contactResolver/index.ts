import type {
  PoSessionCommunicationEndpoint,
  PoSessionPeerDescription,
  PoSessionPeerGraph,
} from '@agimon-ai/po-core/hubChannel';
import type { AuditActorRef } from '@agimon-ai/po-core/serverPlugin';

/** Suggested live channel for inquiring about a historical mutation. Never an access grant. */
export type AuditContactChannel = 'self' | 'team.ask' | 'network.ask' | 'feedback.ask' | 'parent' | 'unavailable';

/** Detached, JSON-safe guidance describing who the caller may try to ask right now. */
export interface AuditContactHint {
  readonly channel: AuditContactChannel;
  readonly available: boolean;
  readonly target?: string;
  readonly reason: string;
  readonly guidance: string;
}

/** Live namespace permissions evaluated for the calling run. */
export interface AuditContactPermissions {
  readonly teamAsk?: boolean;
  readonly networkAsk?: boolean;
  readonly feedbackAsk?: boolean;
  readonly escalateParent?: boolean;
}

/** Caller-scoped live state used to resolve contact hints without mutating presence or grants. */
export interface AuditContactCallerContext {
  readonly sessionId: string;
  /** Caller authority from the code-mode run; defaults to main when omitted by trusted host callers. */
  readonly caller?: 'main' | 'child' | 'fork-readonly';
  /** Active team run IDs currently owned by this session's team. */
  readonly activeTeamRunIds?: ReadonlySet<string> | readonly string[];
  /** Live namespace permissions for the calling agent. */
  readonly permissions?: AuditContactPermissions;
  /** Live inter-session discovery endpoint (read-only). */
  readonly communication?: Pick<PoSessionCommunicationEndpoint, 'readPeerGraph' | 'describePeer'>;
}

function unavailable(reason: string, guidance: string): AuditContactHint {
  return {
    channel: 'unavailable',
    available: false,
    reason,
    guidance,
  };
}

function hasActiveRun(
  activeTeamRunIds: AuditContactCallerContext['activeTeamRunIds'],
  runId: string | undefined,
): boolean {
  if (!runId || !activeTeamRunIds) return false;
  if (activeTeamRunIds instanceof Set) return activeTeamRunIds.has(runId);
  return Array.isArray(activeTeamRunIds) && activeTeamRunIds.includes(runId);
}

function readPeerGraphSafe(communication: AuditContactCallerContext['communication']): PoSessionPeerGraph | undefined {
  if (!communication?.readPeerGraph) return undefined;
  try {
    return communication.readPeerGraph();
  } catch {
    return undefined;
  }
}

function describePeerSafe(
  communication: AuditContactCallerContext['communication'],
  targetSessionId: string,
): PoSessionPeerDescription | undefined {
  if (!communication?.describePeer) return undefined;
  try {
    return communication.describePeer(targetSessionId);
  } catch {
    return undefined;
  }
}

/**
 * Checks whether the exact historical session ID is currently reachable.
 * Never substitutes a different session sharing a profile or display name.
 * Fails closed when live discovery is missing, throws, or disagrees.
 */
function isExactPeerEligible(
  targetSessionId: string,
  communication: AuditContactCallerContext['communication'],
): boolean {
  if (!communication) return false;
  const hasGraph = typeof communication.readPeerGraph === 'function';
  const hasDescribe = typeof communication.describePeer === 'function';
  if (!hasGraph && !hasDescribe) return false;

  if (hasGraph) {
    const graph = readPeerGraphSafe(communication);
    if (!graph) return false;
    const match = graph.peers.find((peer) => peer.sessionId === targetSessionId && peer.self !== true);
    if (!match) return false;
  }

  if (hasDescribe) {
    const described = describePeerSafe(communication, targetSessionId);
    if (!described || described.sessionId !== targetSessionId) return false;
  }

  return true;
}

function escalateOrUnavailable(permissions: AuditContactPermissions | undefined, guidance: string): AuditContactHint {
  if (permissions?.escalateParent === false) {
    return unavailable('restricted_caller', 'Child caller is not permitted to contact this actor directly.');
  }
  return {
    channel: 'parent',
    available: true,
    reason: 'restricted_caller',
    guidance,
  };
}

/**
 * Resolves a live, read-only contact hint for one historical actor.
 * A returned hint is advisory only; actual delivery always reauthorizes.
 */
export function resolveAuditContact(actor: AuditActorRef, context: AuditContactCallerContext): AuditContactHint {
  const { sessionId, caller, permissions, communication } = context;
  const restrictedChild = caller === 'child' || caller === 'fork-readonly';

  if (actor.kind === 'system') {
    return unavailable('system_actor', 'This change was recorded by a system service. No direct contact exists.');
  }

  if (actor.kind === 'unknown') {
    return unavailable('unknown_actor', 'The editor could not be verified. No contact can be suggested.');
  }

  if (actor.kind === 'human') {
    if (restrictedChild) {
      return escalateOrUnavailable(
        permissions,
        'Escalate to the parent session to ask this session\u2019s authorized person.',
      );
    }
    if (permissions?.feedbackAsk === true) {
      return {
        channel: 'feedback.ask',
        available: true,
        reason: 'verified_human',
        guidance:
          'Use feedback.ask to ask this session\u2019s authorized person. This does not grant direct access to a historical account.',
      };
    }
    return unavailable('feedback_unavailable', 'No permitted feedback channel is available in this session right now.');
  }

  // actor.kind === 'assistant'
  const isOwnedChild =
    actor.parentSessionId === sessionId || (actor.sessionId === sessionId && actor.runId !== undefined);
  if (isOwnedChild) {
    if (restrictedChild) {
      return escalateOrUnavailable(
        permissions,
        'Escalate to the parent session rather than contacting child runs directly.',
      );
    }
    if (!actor.runId || !hasActiveRun(context.activeTeamRunIds, actor.runId)) {
      return unavailable('child_run_inactive', 'This child run is no longer active on your team.');
    }
    if (permissions?.teamAsk !== true) {
      return unavailable('team_ask_unavailable', 'team.ask is not permitted for this caller right now.');
    }
    return {
      channel: 'team.ask',
      available: true,
      target: actor.runId,
      reason: 'active_team_child',
      guidance: 'Use team.ask with this verified active run ID. Delivery reauthorizes at send time.',
    };
  }

  if (actor.sessionId === sessionId && !actor.parentSessionId) {
    return {
      channel: 'self',
      available: true,
      target: sessionId,
      reason: 'self',
      guidance: 'Consult this session\u2019s local history.',
    };
  }

  if (restrictedChild) {
    return escalateOrUnavailable(
      permissions,
      'Escalate to the parent session rather than messaging external peers directly.',
    );
  }

  // Another session's child: contact the exact owning parent session when currently eligible.
  if (actor.parentSessionId && actor.parentSessionId !== sessionId) {
    if (permissions?.networkAsk !== true) {
      return unavailable('network_ask_unavailable', 'network.ask is not permitted for this caller right now.');
    }
    if (!isExactPeerEligible(actor.parentSessionId, communication)) {
      return unavailable(
        'peer_unavailable',
        'The owning parent session is stopped, revoked, expired, or not currently reachable. Do not renew presence or bypass approvals.',
      );
    }
    return {
      channel: 'network.ask',
      available: true,
      target: actor.parentSessionId,
      reason: 'peer_parent',
      guidance: 'Use network.ask to contact the owning parent session. Delivery reauthorizes at send time.',
    };
  }

  // Eligible peer or trusted assistant: match the exact historical session ID only.
  if (permissions?.networkAsk !== true) {
    return unavailable('network_ask_unavailable', 'network.ask is not permitted for this caller right now.');
  }
  if (!isExactPeerEligible(actor.sessionId, communication)) {
    return unavailable(
      'peer_unavailable',
      'This historical session is stopped, revoked, expired, or not currently reachable. Do not renew presence or bypass approvals.',
    );
  }
  return {
    channel: 'network.ask',
    available: true,
    target: actor.sessionId,
    reason: actor.trusted ? 'trusted_assistant' : 'eligible_peer',
    guidance: 'Use network.ask to contact this exact historical session. Delivery reauthorizes at send time.',
  };
}
