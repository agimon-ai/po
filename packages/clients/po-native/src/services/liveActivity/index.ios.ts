import { t } from '@agimon-ai/po-core/native';
import { agentInitials, tintFor } from '@agimon-ai/po-native-components';
import { LIVE_ACTIVITY_ROUTE } from '@agimon-ai/po-remote/remoteContract';
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { sessionsStore, splitHostId } from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import {
  ApplicationReleaseType,
  getIosApplicationReleaseTypeAsync,
  getIosPushNotificationServiceEnvironmentAsync,
} from 'expo-application';
import { Directory, File } from 'expo-file-system';
import { widgetsDirectory } from 'expo-widgets';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import type { HostRuntimeState } from '../../app/hostRuntimes';
import { useSessionAvatars } from '../../app/sessionAvatars';
import { isCloudHost } from '../cloudHosts';
import { currentSession, type TrustedSession } from '../deviceTrust';
import { nativeLogger } from '../nativeLogger';
import { sessionActivityURL } from '../sessionTap';
import {
  activityStatus,
  createActivityRefreshClock,
  createSessionActivityOwner,
  type SessionActivityProps,
} from './lifecycle';
import { sessionActivity } from './SessionActivity.ios';

/** The extension receives only a small serializable snapshot, never app state or transcript data. */
export function useSessionActivity(sessionId: string | null, hosts: readonly HostRuntimeState[], ready: boolean) {
  const owner = useRef<ReturnType<typeof createSessionActivityOwner> | undefined>(undefined);
  const blockedHosts = useRef(new Set<string>());
  const knownHosts = useRef(hosts);
  knownHosts.current = hosts;
  const pushSessions = useRef(new Map<string, TrustedSession>());
  const files = useRef(new Map<string, { data: string; file: File; hostId: string }>());
  const chain = useRef(Promise.resolve());
  const preparedAssets = useRef(false);
  const hostId = sessionId ? splitHostId(sessionId)?.hostId : undefined;
  const host = hosts.find((item) => item.host.id === hostId);
  const entry = useStore(
    sessionsStore,
    (state) => (sessionId ? state.byId[sessionId] : undefined),
    (a, b) =>
      a === b ||
      (!!a &&
        !!b &&
        a.summary.id === b.summary.id &&
        a.attach === b.attach &&
        activityStatus(a.summary, true, true) === activityStatus(b.summary, true, true) &&
        a.summary.pendingApprovalCount === b.summary.pendingApprovalCount &&
        a.summary.name === b.summary.name &&
        a.summary.profile?.name === b.summary.profile?.name &&
        a.summary.profile?.displayName === b.summary.profile?.displayName &&
        a.summary.profile?.iconVersion === b.summary.profile?.iconVersion),
  );
  const disconnected = host?.status !== 'connected' || entry?.attach !== 'attached';
  const summary = entry?.summary;
  const status = activityStatus(summary, host?.status === 'connected', entry?.attach === 'attached');
  const canRefresh = ready && !disconnected && status !== 'finished' && host && !isCloudHost(host.host);
  const avatars = useSessionAvatars(sessionId ? [sessionId] : [], sessionId && entry ? { [sessionId]: entry } : {});
  const avatar = sessionId ? avatars[sessionId] : undefined;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!canRefresh) return;
    const clock = createActivityRefreshClock(() => setTick((value) => value + 1));
    const listener = AppState.addEventListener('change', (state) => clock.setActive(state === 'active'));
    clock.setActive(AppState.currentState === 'active', false);
    return () => {
      clock.setActive(false);
      listener.remove();
    };
  }, [canRefresh]);
  useEffect(() => {
    if (!ready) return;
    for (const id of blockedHosts.current)
      if (!hosts.some((item) => item.host.id === id)) blockedHosts.current.delete(id);
    const theme = NATIVE_THEMES.dark;
    // The same name and rules as the session's AgentAvatar in the app, so the faces match.
    const persona = summary?.profile?.displayName ?? summary?.profile?.name ?? summary?.name ?? '';
    const colors = (scheme: 'light' | 'dark') => {
      const { hi, dim, panel, green, magenta } = NATIVE_THEMES[scheme].colors;
      return { hi, dim, panel, green, magenta, tint: NATIVE_THEMES[scheme].colors[`tint-${tintFor(persona)}`] };
    };
    const props: SessionActivityProps | undefined = summary
      ? {
          name: summary.name || t('native.app.session', 'Session'),
          initials: agentInitials(persona),
          status,
          approvalCount: summary.pendingApprovalCount ?? 0,
          labels: {
            working: t('native.liveActivity.working', 'Working'),
            question: t('native.liveActivity.question', 'Question waiting'),
            approval: t('native.liveActivity.approval', 'Approval needed'),
            finished: t('native.liveActivity.finished', 'Finished'),
            stale: t('native.liveActivity.stale', 'Status may be out of date'),
            unavailable: t('native.liveActivity.unavailable', 'Status unavailable'),
          },
          approvalLabel: t('native.liveActivity.approvals', '{count} approvals waiting', {
            count: String(summary.pendingApprovalCount ?? 0),
          }),
          themes: { light: colors('light'), dark: colors('dark') },
          spacing: theme.spacing(1),
        }
      : undefined;
    chain.current = chain.current
      .then(async () => {
        owner.current ??= createSessionActivityOwner(sessionActivity, Date.now, {
          presentation: (value) => {
            const { initials, avatar, labels, themes, spacing } = value;
            return {
              initials,
              ...(avatar ? { avatar } : {}),
              labels,
              themes,
              spacing,
              nameFallback: t('native.app.session', 'Session'),
              approvalLabel: t('native.liveActivity.approvals', '{count} approvals waiting', { count: '{count}' }),
            };
          },
          environment: async () => {
            const environment = await getIosPushNotificationServiceEnvironmentAsync();
            if (environment === 'development' || environment === 'production') return environment;
            return (await getIosApplicationReleaseTypeAsync()) === ApplicationReleaseType.APP_STORE
              ? 'production'
              : undefined;
          },
          register: async (id, registration) => {
            // Only the QR-paired host's existing sealed queue. Never Cloud-account or unsealed HTTP fallback.
            const paired = knownHosts.current.find((item) => item.host.id === id && !isCloudHost(item.host));
            const session = paired && currentSession(id);
            if (!session || blockedHosts.current.has(id)) throw new Error('Paired activity transport unavailable.');
            pushSessions.current.set(id, session);
            const response = await session.sealed({
              method: 'POST',
              target: LIVE_ACTIVITY_ROUTE,
              headers: [['content-type', 'application/json']],
              body: JSON.stringify(registration),
            });
            if (!response.ok) throw new Error('Activity enrollment refused.');
          },
          unregister: async (id, activityId, token) => {
            const session = pushSessions.current.get(id);
            pushSessions.current.delete(id);
            if (!session) return;
            const response = await session.sealed({
              method: 'DELETE',
              target: LIVE_ACTIVITY_ROUTE,
              headers: [['content-type', 'application/json']],
              body: JSON.stringify({ activityId, token }),
            });
            if (!response.ok) throw new Error('Activity removal refused.');
          },
          onError: () => nativeLogger.warn('Live Activity enrollment unavailable.'),
        });
        const retired: File[] = [];
        if (!preparedAssets.current) {
          preparedAssets.current = true;
          try {
            // This directory belongs only to the app-driven activity, not other widgets.
            const directory = new Directory(widgetsDirectory, 'po-session-avatars');
            if (directory.exists) directory.delete();
          } catch {
            nativeLogger.warn('Previous Live Activity avatar cleanup unavailable.');
          }
        }
        if (!disconnected && props && avatar && sessionId && hostId && host) {
          try {
            const previous = files.current.get(sessionId);
            if (previous?.data === avatar) props.avatar = previous.file.uri;
            else {
              const match = /^data:image\/(png|jpeg|webp);base64,(.+)$/su.exec(avatar);
              if (match) {
                const directory = new Directory(widgetsDirectory, 'po-session-avatars');
                directory.create({ intermediates: true, idempotent: true });
                const file = new File(directory, `${Date.now()}-${files.current.size}.${match[1]}`);
                await file.write(match[2], { encoding: 'base64' });
                if (previous) retired.push(previous.file);
                files.current.set(sessionId, { data: avatar, file, hostId });
                props.avatar = file.uri;
              }
            }
          } catch {
            // An inaccessible shared image falls back to the same profile initials.
            nativeLogger.warn('Live Activity avatar unavailable.');
          }
        }
        await owner.current.reconcile({
          sessionId,
          disconnected,
          freshnessTick: tick,
          enrollmentSessionId: sessionId ? splitHostId(sessionId)?.localId : undefined,
          hostId,
          hostIds: hosts
            .filter((item) => !isCloudHost(item.host) && !blockedHosts.current.has(item.host.id))
            .map((item) => item.host.id),
          props,
          url:
            sessionId && hostId
              ? sessionActivityURL({ hostRef: hostId, sessionId: splitHostId(sessionId)!.localId })
              : undefined,
        });
        for (const file of retired) if (file.exists) file.delete();
        for (const [id, asset] of files.current) {
          if (hosts.some((item) => item.host.id === asset.hostId)) continue;
          if (asset.file.exists) asset.file.delete();
          files.current.delete(id);
        }
      })
      .catch(() => nativeLogger.warn('Live Activity reconciliation unavailable.'));
  }, [sessionId, hosts, ready, host, hostId, disconnected, status, summary, avatar, tick]);
  useEffect(
    () => () => {
      chain.current = chain.current
        .then(async () => {
          await owner.current?.stop();
          for (const { file } of files.current.values()) if (file.exists) file.delete();
          files.current.clear();
        })
        .catch(() => nativeLogger.warn('Live Activity cleanup unavailable.'));
    },
    [],
  );
  return useMemo(
    () => ({
      async stopHost(hostId: string) {
        // Synchronous block prevents an in-flight token event from re-enrolling before trust keys are removed.
        blockedHosts.current.add(hostId);
        await chain.current;
        await owner.current?.stop(hostId);
      },
    }),
    [],
  );
}
