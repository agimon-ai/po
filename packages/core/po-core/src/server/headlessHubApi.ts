import type {
  PoSessionActivity,
  PoSessionIdentity,
  PoSessionMemberStatus,
  PoSessionVoicePresence,
} from '../exports/hubChannel';
import {
  HOME_ENTITY_LIMIT,
  HOME_PAGE_LIMIT,
  HOME_RECENT_KINDS,
  HOME_RECENT_LIMIT,
  type HomeSnapshot,
  type HomeItem,
  type HomeSourceStatus,
} from '../schemas/home';
import {
  CONTROL_CHARACTERS,
  MAX_ACTIVITY_LABEL,
  MAX_SESSION_SUMMARY,
  MEMBER_STATUS_TTL_MS,
} from './headlessHubHelpers';
import type { HeadlessHubState } from './headlessHubState';
import type { HeadlessHub } from './headlessHubTypes';

const freezeIdentity = ({ personaName, position }: PoSessionIdentity): PoSessionIdentity =>
  Object.freeze({
    ...(personaName === undefined ? {} : { personaName }),
    ...(position === undefined ? {} : { position: Object.freeze({ id: position.id, title: position.title }) }),
  });

export function createHubApiState(
  hub: HeadlessHubState,
): Pick<
  HeadlessHub,
  | 'sessionService'
  | 'directEvents'
  | 'readHome'
  | 'snapshot'
  | 'session'
  | 'setPendingSessionSetups'
  | 'setSessionActivity'
  | 'setSessionWorkflows'
  | 'setSessionPendingAsks'
  | 'sessionPendingAsks'
  | 'setSessionVoicePresence'
  | 'setSessionIdentities'
  | 'sessionIdentity'
  | 'setSessionSummary'
  | 'setSessionStatus'
  | 'computerUse'
> {
  const {
    activities,
    activitySources,
    directEvents,
    emit,
    identities,
    options,
    pendingAsks,
    pendingSetups,
    present,
    reportChannelCleanupFailure,
    selectedChannels,
    sessionService,
    sessions,
    statuses,
    summaries,
    voicePresences,
    workflows,
  } = hub;
  return {
    sessionService,
    directEvents,
    ...(options.computerUse === undefined ? {} : { computerUse: options.computerUse }),
    async readHome(request, authorizeSession, scoped) {
      if (
        !request ||
        typeof request !== 'object' ||
        Array.isArray(request) ||
        (request.source !== undefined && (typeof request.source !== 'string' || request.source.length > 128)) ||
        (request.workspaceId !== undefined &&
          (typeof request.workspaceId !== 'string' || request.workspaceId.length > 256))
      )
        throw new Error('Invalid Home request.');
      const offset = Number.isSafeInteger(request?.offset) && request.offset! >= 0 ? request.offset! : 0;
      const limit =
        Number.isSafeInteger(request?.limit) && request.limit! > 0
          ? Math.min(request.limit!, HOME_PAGE_LIMIT)
          : HOME_PAGE_LIMIT;
      const counts: HomeSnapshot['counts'] = {
        decision: 0,
        failure: 0,
        blocked: 0,
        running: 0,
        queued: 0,
        paused: 0,
        completed: 0,
      };
      const statuses = new Map<string, HomeSourceStatus>();
      const entities = new Map<string, HomeItem>();
      // Later async projections may outlive an earlier session's authorization.
      const readers = new Set<string>();
      let examined = 0;
      let projectors = 0;
      for (const session of sessions.values()) {
        if (
          hub.closed ||
          !authorizeSession(session.id) ||
          (request.workspaceId !== undefined && request.workspaceId !== session.workspaceId)
        )
          continue;
        for (const { channel, source } of selectedChannels(session)) {
          if (!source.homeFor || (request.source !== undefined && request.source !== channel.frameType)) continue;
          const key = JSON.stringify([channel.frameType, session.workspaceId]);
          const status = statuses.get(key) ?? {
            source: channel.frameType,
            ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
            coverage: 'ready' as const,
          };
          readers.add(session.id);
          statuses.set(key, status);
          if (examined >= HOME_ENTITY_LIMIT || projectors++ >= HOME_ENTITY_LIMIT) {
            status.coverage = 'partial';
            continue;
          }
          try {
            const projection = await hub.readHomeProjection(session, channel.frameType, source);
            if (!projection) {
              status.coverage = 'partial';
              continue;
            }
            if (projection.coverage === 'partial' || status.coverage === 'partial') status.coverage = 'partial';
            else if (projection.coverage === 'unavailable') status.coverage = 'unavailable';
            for (const entity of projection.entities) {
              const allowed = [entity.sessionId, ...(entity.relatedSessionIds ?? [])].every((id) => {
                const referenced = sessions.get(id);
                return (
                  referenced !== undefined && referenced.workspaceId === session.workspaceId && authorizeSession(id)
                );
              });
              // A hidden reference cannot consume a scoped page or change its coverage.
              if (scoped && (!allowed || entity.kind === 'decision')) continue;
              examined += 1;
              if (examined > HOME_ENTITY_LIMIT) {
                status.coverage = 'partial';
                break;
              }
              if (!allowed) {
                status.coverage = 'partial';
                continue;
              }
              readers.add(entity.sessionId);
              for (const id of entity.relatedSessionIds ?? []) readers.add(id);
              const { relatedSessionIds: _related, ...publicEntity } = entity;
              const identity = JSON.stringify([channel.frameType, session.workspaceId, entity.id]);
              const previous = entities.get(identity);
              if (!previous || Date.parse(entity.updatedAt) > Date.parse(previous.updatedAt))
                entities.set(identity, {
                  ...publicEntity,
                  source: channel.frameType,
                  ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
                });
            }
          } catch (error) {
            // A package projector cannot fail the read or claim complete coverage.
            status.coverage = 'partial';
            reportChannelCleanupFailure(
              `Home projector '${channel.frameType}' failed for '${session.id}': ${String(error)}`,
            );
          }
        }
      }
      if (hub.closed || [...readers].some((id) => !sessions.has(id) || !authorizeSession(id)))
        throw new Error('Home access changed. Refresh to retry.');
      for (const status of statuses.values())
        status.counts = {
          decision: 0,
          failure: 0,
          blocked: 0,
          running: 0,
          queued: 0,
          paused: 0,
          completed: 0,
        };
      for (const entity of entities.values()) {
        const status = statuses.get(JSON.stringify([entity.source, entity.workspaceId]));
        if (status?.counts) status.counts[entity.kind] += 1;
      }
      const attention = [...entities.values()]
        .filter((entity) => {
          counts[entity.kind] += 1;
          return ['decision', 'failure', 'blocked', 'paused'].includes(entity.kind);
        })
        .sort(
          (a, b) =>
            ['decision', 'failure', 'blocked', 'paused'].indexOf(a.kind) -
              ['decision', 'failure', 'blocked', 'paused'].indexOf(b.kind) ||
            Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
            a.id.localeCompare(b.id) ||
            a.source.localeCompare(b.source),
        );
      // What Po is doing and finished, for a feed; counts above stay authoritative.
      const recent = [...entities.values()]
        .filter((entity) => HOME_RECENT_KINDS.includes(entity.kind))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id))
        .slice(0, HOME_RECENT_LIMIT);
      return {
        version: 1,
        observedAt: new Date().toISOString(),
        sources: [...statuses.values()],
        counts,
        items: attention.slice(offset, offset + limit),
        recent,
        total: attention.length,
        ...(offset + limit < attention.length ? { nextOffset: offset + limit } : {}),
      };
    },
    snapshot: () => [...sessions.values()].map(present),
    session: (sessionId) => {
      const session = sessions.get(sessionId);
      return session === undefined ? undefined : present(session);
    },
    setPendingSessionSetups(sessionId, pending) {
      const session = sessions.get(sessionId);
      if (!session || JSON.stringify(pendingSetups.get(sessionId) ?? []) === JSON.stringify(pending)) return;
      pendingSetups.set(sessionId, Object.freeze([...pending]));
      emit({ kind: 'upsert', session: present(session) });
    },
    setSessionActivity(sessionId, activity, source) {
      const session = sessions.get(sessionId);
      if (session === undefined) return;
      if (activity === undefined) {
        const currentSource = activitySources.get(sessionId);
        if (source !== undefined && currentSource !== source) return;
        const had = activities.delete(sessionId);
        activitySources.delete(sessionId);
        if (had) emit({ kind: 'upsert', session: present(session) });
        return;
      }
      const next: PoSessionActivity = Object.freeze({
        label: activity.label.slice(0, MAX_ACTIVITY_LABEL),
        ...(activity.attention === true ? { attention: true } : {}),
        ...(activity.since === undefined ? {} : { since: activity.since }),
        ...(activity.tone === undefined ? {} : { tone: activity.tone }),
      });
      const sameValue = JSON.stringify(activities.get(sessionId)) === JSON.stringify(next);
      activitySources.set(sessionId, source);
      if (sameValue) return;
      activities.set(sessionId, next);
      emit({ kind: 'upsert', session: present(session) });
    },
    setSessionWorkflows(sessionId, next) {
      const session = sessions.get(sessionId);
      if (session === undefined || JSON.stringify(workflows.get(sessionId) ?? []) === JSON.stringify(next)) return;
      if (next.length === 0) workflows.delete(sessionId);
      else workflows.set(sessionId, Object.freeze(next.map((run) => Object.freeze({ ...run }))));
      emit({ kind: 'upsert', session: present(session) });
    },
    setSessionPendingAsks(sessionId, count, source) {
      const trimmedSource = source.trim();
      if (trimmedSource.length === 0) return;
      const session = sessions.get(sessionId);
      const nextCount = Number.isSafeInteger(count) && count > 0 ? count : undefined;
      const bySource = pendingAsks.get(sessionId);
      if (bySource?.get(trimmedSource) === nextCount) return;
      if (nextCount === undefined) {
        if (bySource !== undefined) {
          bySource.delete(trimmedSource);
          if (bySource.size === 0) pendingAsks.delete(sessionId);
        }
      } else {
        const target = bySource ?? new Map<string, number>();
        target.set(trimmedSource, nextCount);
        if (bySource === undefined) pendingAsks.set(sessionId, target);
      }
      if (session !== undefined) emit({ kind: 'upsert', session: present(session) });
      else if (options.dormantSessions?.().some((entry) => entry.sessionId === sessionId))
        emit({ kind: 'dormant_changed', sessionId });
    },
    sessionPendingAsks(sessionId) {
      const bySource = pendingAsks.get(sessionId);
      if (bySource === undefined || bySource.size === 0) return undefined;
      const record: Record<string, number> = {};
      for (const [source, count] of bySource) record[source] = count;
      return Object.freeze(record);
    },
    setSessionVoicePresence(sessionId, presence) {
      const session = sessions.get(sessionId);
      if (session === undefined) return;
      if (presence === undefined) {
        if (voicePresences.delete(sessionId)) emit({ kind: 'upsert', session: present(session) });
        return;
      }
      const next: PoSessionVoicePresence = Object.freeze({
        mode: presence.mode,
        state: presence.state,
      });
      if (next.mode === 'live') {
        for (const [otherId, otherPresence] of voicePresences) {
          if (otherId !== sessionId && otherPresence.mode === 'live') {
            voicePresences.delete(otherId);
            const otherSession = sessions.get(otherId);
            if (otherSession !== undefined) emit({ kind: 'upsert', session: present(otherSession) });
          }
        }
      }
      const current = voicePresences.get(sessionId);
      if (current?.mode === next.mode && current?.state === next.state) return;
      voicePresences.set(sessionId, next);
      emit({ kind: 'upsert', session: present(session) });
    },
    setSessionIdentities(next) {
      const changed: string[] = [];
      for (const sessionId of new Set([...identities.keys(), ...next.keys()])) {
        const identity = next.get(sessionId);
        if (JSON.stringify(identities.get(sessionId)) === JSON.stringify(identity)) continue;
        if (identity === undefined) identities.delete(sessionId);
        else identities.set(sessionId, freezeIdentity(identity));
        changed.push(sessionId);
      }
      // Publish after every entry is stored, so a listener never reads a half-applied chart.
      for (const sessionId of changed) {
        const session = sessions.get(sessionId);
        if (session !== undefined) emit({ kind: 'upsert', session: present(session) });
        else if (options.dormantSessions?.().some((entry) => entry.sessionId === sessionId))
          emit({ kind: 'dormant_changed', sessionId });
      }
    },
    sessionIdentity: (sessionId) => identities.get(sessionId),
    setSessionSummary(sessionId, summary) {
      const session = sessions.get(sessionId);
      if (session === undefined) return;
      const next = summary?.replace(CONTROL_CHARACTERS, ' ').trim().slice(0, MAX_SESSION_SUMMARY).trim() || undefined;
      if (summaries.get(sessionId) === next) return;
      if (next === undefined) summaries.delete(sessionId);
      else summaries.set(sessionId, next);
      emit({ kind: 'upsert', session: present(session) });
    },
    setSessionStatus(sessionId, input, expiresAt) {
      if (!sessions.has(sessionId)) return undefined;
      if (input === undefined) {
        statuses.delete(sessionId);
        return undefined;
      }
      const text =
        input.text?.replace(CONTROL_CHARACTERS, ' ').trim().slice(0, MAX_SESSION_SUMMARY).trim() || undefined;
      const busy = input.busy === true ? (true as const) : undefined;
      if (text === undefined && busy === undefined) {
        statuses.delete(sessionId);
        return undefined;
      }
      const expiryMs = expiresAt === undefined ? Date.now() + MEMBER_STATUS_TTL_MS : Date.parse(expiresAt);
      if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
        statuses.delete(sessionId);
        return undefined;
      }
      const next: PoSessionMemberStatus = {
        ...(text === undefined ? {} : { text }),
        ...(busy === undefined ? {} : { busy }),
        expiresAt: expiresAt === undefined ? new Date(expiryMs).toISOString() : expiresAt,
      };
      statuses.set(sessionId, next);
      return { ...next };
    },
  };
}
