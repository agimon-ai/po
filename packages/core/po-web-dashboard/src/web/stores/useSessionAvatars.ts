import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { recordBrowserError } from '../lib/browserTelemetry';
import { splitHostId } from '../lib/hostIdentity';
import { loadSessionAvatar, readSessionIconVersion } from '../lib/sessionAvatar';
import {
  createSessionAvatarController,
  type SessionAvatarController,
  type SessionAvatarWant,
} from '../lib/sessionAvatarController';
import { type SessionMeta, sessionsStore } from './sessionsStore';

/**
 * Loads each distinct profile avatar once, keyed by host, profile and icon version so
 * sessions sharing a persona share one image, and revokes images no card shows.
 */
export function useSessionAvatars(order: readonly string[], byId: Readonly<Record<string, SessionMeta>>) {
  const hostAuthOwnerEpochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const sessionToKey = new Map<string, string>();
  const wantedByKey = new Map<string, { version: string; live: string[]; dormant: string[] }>();
  const pending = new Map<string, { id: string; workspaceId: string; name: string }>();
  const [recovered, setRecovered] = useState<ReadonlyMap<string, string>>(new Map());
  const readySignals: string[] = [];

  for (const id of order) {
    const meta = byId[id];
    const profile = meta?.summary.profile;
    if (!profile) continue;
    let version = profile.iconVersion;
    if (version === undefined) {
      // The first live snapshot can precede asynchronous owner resolution. A later
      // upsert normally supplies the icon; recover if that upsert was missed.
      const summary = meta?.summary;
      // po-assistant-terminology: ignore - legacy session settings wire field.
      const assistant = summary?.bot !== undefined || summary?.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
      if (!assistant || profile.displayName || !summary.workspaceId || summary.dormant) continue;
      const epoch = hostAuthOwnerEpochs?.[splitHostId(id)?.hostId ?? 'default'];
      const recoveryId = JSON.stringify([id, summary.workspaceId, profile.name, epoch]);
      pending.set(recoveryId, { id, workspaceId: summary.workspaceId, name: profile.name });
      version = recovered.get(recoveryId);
      if (!version) continue;
    }
    const hostId = splitHostId(id)?.hostId ?? 'local';
    const key = `${hostId}:${profile.name}:${version}`;
    sessionToKey.set(id, key);
    let entry = wantedByKey.get(key);
    if (entry === undefined) {
      entry = { version, live: [], dormant: [] };
      wantedByKey.set(key, entry);
    }
    if (meta.summary.dormant === true) {
      entry.dormant.push(id);
    } else {
      entry.live.push(id);
    }
    // Workspace ownership can arrive after attach, including for stopped sessions.
    // sessionApiPath cannot address the portrait until the workspace is known.
    if (meta.summary.workspaceId) {
      readySignals.push(
        JSON.stringify([key, id, meta.summary.workspaceId, meta.attach === 'attached', meta.summary.dormant === true]),
      );
    }
  }

  const checks = useRef(new Map<string, AbortController>());
  useEffect(() => {
    for (const [key, check] of checks.current) {
      if (pending.has(key)) continue;
      check.abort();
      checks.current.delete(key);
      if (recovered.has(key))
        setRecovered((previous) => {
          const next = new Map(previous);
          next.delete(key);
          return next;
        });
    }
    for (const [key, { id, workspaceId, name }] of pending) {
      if (checks.current.has(key)) continue;
      const check = new AbortController();
      checks.current.set(key, check);
      const timer = setTimeout(async () => {
        try {
          const version = await readSessionIconVersion(id, workspaceId, name, check.signal);
          if (!version || check.signal.aborted) return;
          setRecovered((previous) => new Map(previous).set(key, version));
        } catch (error) {
          if (!check.signal.aborted) recordBrowserError('session_avatar', error, id);
        }
      }, 2500);
      check.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    }
  });
  useEffect(() => {
    const active = checks.current;
    return () => {
      for (const check of active.values()) check.abort();
      active.clear();
    };
  }, []);

  const wanted: SessionAvatarWant[] = [];
  for (const [key, { version, live, dormant }] of wantedByKey) {
    wanted.push({ key, version, candidates: [...live, ...dormant] });
  }
  const wantedKey = wanted.map(({ key, candidates }) => `${key}=${candidates.join(',')}`).join('\n');
  const authEpochKey = hostAuthOwnerEpochs
    ? Object.entries(hostAuthOwnerEpochs)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([host, epoch]) => `${host}:${String(epoch)}`)
        .join(',')
    : '';
  const recoveryKey = `${readySignals.join('|')}#${authEpochKey}`;

  const [loaded, setLoaded] = useState<Readonly<Record<string, string>>>({});
  const controllerRef = useRef<SessionAvatarController | null>(null);
  const lastRecoveryKeyRef = useRef<string>(recoveryKey);
  if (controllerRef.current === null) {
    controllerRef.current = createSessionAvatarController({
      load: (sessionId, version, signal) => loadSessionAvatar(sessionId, version, signal),
      revoke: (url) => URL.revokeObjectURL(url),
      onChange: (next) => setLoaded(next),
    });
  }

  useEffect(() => {
    const controller = controllerRef.current!;
    controller.mount();
    controller.sync(wanted);
    const onOnline = () => controller.recover();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onOnline);
      }
      controller.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial mount syncs latest wanted; subsequent updates run in the effect below.
  }, []);

  useEffect(() => {
    controllerRef.current?.sync(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` is rebuilt each render; `wantedKey` tracks its content.
  }, [wantedKey]);

  useEffect(() => {
    if (lastRecoveryKeyRef.current === recoveryKey) return;
    lastRecoveryKeyRef.current = recoveryKey;
    controllerRef.current?.recover();
  }, [recoveryKey]);

  const urls: Record<string, string> = {};
  for (const [id, key] of sessionToKey) {
    const url = loaded[key];
    if (url !== undefined) urls[id] = url;
  }
  return urls;
}
