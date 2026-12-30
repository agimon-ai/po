import {
  MAX_SESSION_GROUP_LENGTH,
  MAX_SESSION_GROUPS,
  normalizeSessionGroupName,
  t,
  type NativeTemplateSessionsProps,
  type WebTemplateRailSession,
} from '@agimon-ai/po-core/native';
import { splitHostId } from '@agimon-ai/po-web-dashboard/core';

/** Mirrors the server's limits so the groups editor can say no before a round trip. */
export const MAX_GROUPS = MAX_SESSION_GROUPS;
export const MAX_GROUP_LENGTH = MAX_SESSION_GROUP_LENGTH;

export type NativeSessionGroupHostResolution =
  | {
      kind: 'resolved';
      hostId: string;
      hostLabel: string;
      connected: boolean;
      status: NonNullable<NativeTemplateSessionsProps['hostPresentation']>['hosts'][number]['status'];
    }
  | { kind: 'single' }
  | { kind: 'unknown' };

/**
 * Resolves explicit host ownership for a native session's group actions.
 * Never treats two unmapped/unknown sessions (`undefined === undefined`) as sharing a computer.
 */
export function resolveNativeSessionGroupHost(
  sessionId: string,
  hostPresentation: NativeTemplateSessionsProps['hostPresentation'],
): NativeSessionGroupHostResolution {
  const splitOwner = splitHostId(sessionId)?.hostId;
  if (hostPresentation === undefined) {
    return splitOwner === undefined ? { kind: 'single' } : { kind: 'unknown' };
  }
  const ownerHostId = hostPresentation.hostForId[sessionId] ?? splitOwner;
  if (ownerHostId === undefined) return { kind: 'unknown' };
  const host = hostPresentation.hosts.find((entry) => entry.id === ownerHostId);
  if (host === undefined) return { kind: 'unknown' };
  return {
    kind: 'resolved',
    hostId: ownerHostId,
    hostLabel: host.label,
    connected: host.status === 'connected',
    status: host.status,
  };
}

/** Filters peer sessions to the exact owning computer; unknown ownership isolates to the edited session only. */
export function filterHostPeerSessions(
  sessions: readonly WebTemplateRailSession[],
  editedSession: WebTemplateRailSession,
  resolution: NativeSessionGroupHostResolution,
  hostPresentation: NativeTemplateSessionsProps['hostPresentation'],
): readonly WebTemplateRailSession[] {
  if (resolution.kind === 'unknown') return [editedSession];
  if (resolution.kind === 'single') {
    return sessions.filter((candidate) => splitHostId(candidate.id)?.hostId === undefined);
  }
  return sessions.filter((candidate) => {
    const candidateHost = hostPresentation?.hostForId[candidate.id] ?? splitHostId(candidate.id)?.hostId;
    return candidateHost !== undefined && candidateHost === resolution.hostId;
  });
}

export interface SessionGroupOption {
  name: string;
  /** Other sessions in the group; the edited session is left out, since its check says it. */
  members: readonly string[];
  /** Total persisted sessions carrying this group on the owning host (including the edited session). */
  totalMembers: number;
}

/** Canonicalizes a list of group names with protocol NFC normalization, dropping blanks and duplicates. */
export function normalizeGroupList(groups: readonly string[] | undefined): string[] {
  if (groups === undefined) return [];
  return [...new Set(groups.map(normalizeSessionGroupName).filter((name) => name !== ''))];
}

/** True when two group lists contain the same NFC-normalized set of group names. */
export function sameGroupSet(left: readonly string[], right: readonly string[]): boolean {
  const a = normalizeGroupList(left);
  const b = normalizeGroupList(right);
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((name) => setA.has(name));
}

/** Every group some session on the owning host uses, in rail order, with member summaries. */
export function sessionGroupOptions(
  sessions: readonly WebTemplateRailSession[],
  editedId: string,
  extra: readonly string[] = [],
): SessionGroupOption[] {
  const normalizedSessions = sessions.map((session) => ({
    session,
    groups: normalizeGroupList(session.groups),
  }));
  const names = [...new Set([...normalizedSessions.flatMap(({ groups }) => groups), ...normalizeGroupList(extra)])];
  return names.map((name) => {
    const allInGroup = normalizedSessions.filter(({ groups }) => groups.includes(name));
    return {
      name,
      members: allInGroup
        .filter(({ session }) => session.id !== editedId)
        .map(({ session }) => session.name || t('nativeDashboard.sessionMenus.untitled', 'Untitled')),
      totalMembers: allInGroup.length,
    };
  });
}

/** Why a typed name cannot become a group, or undefined when it can. */
export function createProblem(rawName: string, count: number): string | undefined {
  const name = normalizeSessionGroupName(rawName);
  if (name.length > MAX_SESSION_GROUP_LENGTH)
    return t('nativeDashboard.sessionGroups.nameTooLong', 'Group names are at most {max} characters.', {
      max: MAX_SESSION_GROUP_LENGTH,
    });
  if (count >= MAX_SESSION_GROUPS)
    return t('nativeDashboard.sessionGroups.tooMany', 'A session can belong to at most {max} groups.', {
      max: MAX_SESSION_GROUPS,
    });
  return undefined;
}
