import type { PoSessionMemberStatus } from '@agimon-ai/po-core/hubChannel';
import { useT } from '@agimon-ai/po-core/native';
import { sessionApiPath } from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  fontOf,
  ListRow,
  LoadingState,
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { useSurfaceActivity } from '@agimon-ai/po-native-components/surfaceActivity';
import { qualifyHostId, sessionsStore, splitHostId } from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';
import { AppState, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { apiTransportForHost } from '../services/apiTransport';

export interface PeerGraphNode {
  id: string;
  label: string;
  role: string;
  sessionId?: string;
  detail?: string;
  status?: PoSessionMemberStatus;
}

export interface PeerGraph {
  nodes: PeerGraphNode[];
  links: { source: string; target: string; kinds: string[] }[];
  layerStatus: { peers: string };
}

const MAX_MEMBER_STATUS_TIMER_MS = 2_147_483_647;

// ponytail: lift to @agimon-ai/po-core/web if a third caller appears.
function memberStatusLine(
  status: PoSessionMemberStatus | undefined,
  now: number,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!status) return undefined;
  const expiresMs = Date.parse(status.expiresAt);
  if (!Number.isFinite(expiresMs) || expiresMs <= now) return undefined;
  const text = status.text?.trim() ?? '';
  if (status.busy && text) return t('native.orgChart.memberBusyWithText', 'Busy · {text}', { text });
  if (status.busy) return t('native.orgChart.memberBusy', 'Busy');
  return text || undefined;
}

export interface SessionPeersSheetContentProps {
  sessionName: string;
  context: string;
  localSessionId?: string;
  result: PeerGraph | 'error' | 'unavailable' | undefined;
  selection: string | undefined;
  onSelect: (id: string | undefined) => void;
  canOpenPeer: (node: PeerGraphNode) => boolean;
  onOpenPeer: (node: PeerGraphNode) => void;
  onRetry: () => void;
  now: number;
}

export function SessionPeersSheetContent({
  sessionName,
  context,
  localSessionId,
  result,
  selection,
  onSelect,
  canOpenPeer,
  onOpenPeer,
  onRetry,
  now,
}: SessionPeersSheetContentProps) {
  const t = useT();
  const graph = typeof result === 'object' ? result : undefined;
  const self = graph?.nodes.find((node) => node.role === 'peer' && node.sessionId === localSessionId);
  const peers = graph?.nodes.filter((node) => node.role === 'peer' && node.sessionId && node.id !== self?.id) ?? [];
  const peer = peers.find((node) => node.id === selection);
  const relation = (node: PeerGraphNode) => {
    const links = graph?.links.filter(({ kinds }) => kinds.includes('reports-to')) ?? [];
    if (links.some(({ source, target }) => source === self?.id && target === node.id))
      return t('native.orgChart.peerReportsTo', '{from} reports to {to}.', { from: sessionName, to: node.label });
    if (links.some(({ source, target }) => source === node.id && target === self?.id))
      return t('native.orgChart.peerReportsTo', '{from} reports to {to}.', { from: node.label, to: sessionName });
    return t('native.orgChart.reachablePeer', 'Reachable local session');
  };
  const profile = graph?.links.find(
    ({ source, kinds }) => source === peer?.id && kinds.includes('uses-profile'),
  )?.target;
  const evidence =
    peer &&
    graph?.links.flatMap(({ source, target, kinds }) => {
      const node = graph.nodes.find((entry) => entry.id === source);
      if (!node) return [];
      if (target === profile && kinds.includes('configured-for'))
        return [
          { id: `${source}:configured`, label: t('native.orgChart.configuredFor', 'Configured for'), name: node.label },
        ];
      if (target === peer.id && kinds.includes('applied-in'))
        return [{ id: `${source}:applied`, label: t('native.orgChart.appliedIn', 'Applied in'), name: node.label }];
      return [];
    });
  const selectedStatus = peer ? memberStatusLine(peer.status, now, t) : undefined;
  return (
    <>
      <SheetHeader>
        <SheetTitle>{peer?.label ?? t('native.orgChart.peers', 'Session peers')}</SheetTitle>
      </SheetHeader>
      <SheetBody>
        <SheetDescription>
          {sessionName} · {context}
        </SheetDescription>
        {peer ? (
          <>
            <SheetDescription>{relation(peer)}</SheetDescription>
            {selectedStatus && (
              <SheetDescription>
                {t('native.orgChart.memberStatus', 'Session status: {status}', { status: selectedStatus })}
              </SheetDescription>
            )}
            {evidence?.map((item) => (
              <ListRow key={item.id} title={item.label} description={item.name} />
            ))}
            {canOpenPeer(peer) && (
              <Button size="card" variant="primary" onPress={() => onOpenPeer(peer)}>
                {t('native.orgChart.openSession', 'Open session')}
              </Button>
            )}
            <Button size="card" variant="ghost" onPress={() => onSelect(undefined)}>
              {t('native.orgChart.backToPeers', 'Back to peers')}
            </Button>
          </>
        ) : result === 'unavailable' || (graph && graph.layerStatus.peers !== 'included') ? (
          <EmptyState size="compact" title={t('native.orgChart.peersUnavailable', 'Peer information unavailable')} />
        ) : result === 'error' ? (
          <EmptyState
            size="compact"
            tone="error"
            title={t('native.orgChart.peersError', 'Couldn’t load session peers')}
            action={{
              label: t('native.orgChart.retry', 'Try again'),
              onAction: onRetry,
            }}
          />
        ) : !graph ? (
          <LoadingState label={t('native.orgChart.loadingPeers', 'Loading session peers')} />
        ) : peers.length === 0 ? (
          <EmptyState size="compact" title={t('native.orgChart.peersEmpty', 'No other reachable peers')} />
        ) : (
          peers.map((item) => {
            const peerRelation = relation(item);
            const statusLine = memberStatusLine(item.status, now, t);
            return (
              <ListRow
                key={item.id}
                title={item.label}
                description={
                  statusLine ? (
                    <>
                      <Text numberOfLines={2} style={styles.relation}>
                        {peerRelation}
                      </Text>
                      <Text numberOfLines={1} style={styles.status}>
                        {statusLine}
                      </Text>
                    </>
                  ) : (
                    peerRelation
                  )
                }
                accessibilityLabel={
                  statusLine
                    ? t('native.orgChart.peerWithStatus', '{name}, {relation}, {status}', {
                        name: item.label,
                        relation: peerRelation,
                        status: statusLine,
                      })
                    : undefined
                }
                disclosure
                onPress={() => onSelect(item.id)}
              />
            );
          })
        )}
        <SheetClose size="card" variant="ghost">
          {t('native.orgChart.close', 'Close')}
        </SheetClose>
      </SheetBody>
    </>
  );
}

export function SessionPeersSheet({
  sessionId,
  sessionName,
  context,
  onOpenSession,
  now,
}: {
  sessionId: string;
  sessionName: string;
  context: string;
  onOpenSession: (id: string) => void;
  now?: number;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<string>();
  const [result, setResult] = useState<PeerGraph | 'error' | 'unavailable'>();
  const [attempt, setAttempt] = useState(0);
  const active = useSurfaceActivity();
  const [statusClock, setStatusClock] = useState(() => Date.now());
  const effectiveNow = now ?? statusClock;
  const host = splitHostId(sessionId);
  const inventory = useStore(sessionsStore, (state) => state.byId);
  const hostId = host?.hostId;
  useEffect(() => {
    if (!open || hostId === undefined) return;
    const controller = new AbortController();
    void Promise.resolve()
      .then(() =>
        apiTransportForHost(hostId)(`${sessionApiPath(sessionId)}/plugins/brain/peers`, { signal: controller.signal }),
      )
      .then(async (response) =>
        response.ok
          ? ((await response.json()) as PeerGraph)
          : response.status < 500
            ? ('unavailable' as const)
            : ('error' as const),
      )
      .then((body) => {
        if (!controller.signal.aborted) setResult(body);
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult('error');
      });
    return () => controller.abort();
  }, [open, hostId, sessionId, attempt]);

  const graph = typeof result === 'object' ? result : undefined;
  useEffect(() => {
    if (!active || !open || now !== undefined) return;
    const selfId = graph?.nodes.find((node) => node.role === 'peer' && node.sessionId === host?.localId)?.id;
    const currentNow = Date.now();
    let earliest = Infinity;
    let missed = false;
    for (const node of graph?.nodes ?? []) {
      if (node.role !== 'peer' || !node.sessionId || node.id === selfId || !node.status) continue;
      const exp = Date.parse(node.status.expiresAt);
      if (!Number.isFinite(exp)) continue;
      if (exp <= currentNow) {
        if (exp > statusClock) missed = true;
        continue;
      }
      if (exp < earliest) earliest = exp;
    }
    if (missed) {
      setStatusClock(currentNow);
      return;
    }
    const timer =
      AppState.currentState === 'active' && Number.isFinite(earliest)
        ? setTimeout(() => setStatusClock(Date.now()), Math.min(earliest - currentNow, MAX_MEMBER_STATUS_TIMER_MS))
        : undefined;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') setStatusClock(Date.now());
      else if (timer !== undefined) clearTimeout(timer);
    });
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      subscription.remove();
    };
  }, [active, open, now, graph, host?.localId, statusClock]);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    setSelection(undefined);
    setResult(undefined);
  };
  return (
    <Sheet open={open} onOpenChange={changeOpen}>
      <ListRow
        title={t('native.orgChart.peers', 'Session peers')}
        description={t('native.orgChart.peersDetail', 'View reachable peers')}
        disclosure
        onPress={() => changeOpen(true)}
      />
      <SheetContent snapPoints={['75%']}>
        <SessionPeersSheetContent
          sessionName={sessionName}
          context={context}
          localSessionId={host?.localId}
          result={result}
          selection={selection}
          onSelect={setSelection}
          canOpenPeer={(peer) => {
            const target = host && peer.sessionId ? qualifyHostId(host.hostId, peer.sessionId) : undefined;
            return Boolean(target && inventory[target]?.canInteract);
          }}
          onOpenPeer={(peer) => {
            const target = host && peer.sessionId ? qualifyHostId(host.hostId, peer.sessionId) : undefined;
            if (!target || !sessionsStore.state.byId[target]?.canInteract) return;
            changeOpen(false);
            onOpenSession(target);
          }}
          onRetry={() => {
            setResult(undefined);
            setAttempt((v) => v + 1);
          }}
          now={effectiveNow}
        />
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  relation: {
    color: theme.colors.faint,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  status: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
