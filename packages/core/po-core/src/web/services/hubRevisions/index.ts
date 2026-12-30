/**
 * The host's revision topics, pushed over the hub socket instead of polled.
 *
 * Each topic is a counter the host raises when its data changes. A view reads its topic and fetches
 * again when the counter moves, and on first render. Topics read `host:<name>` (prefixed by the host
 * id on the phone, `<hostId>/host:<name>`) or `workspace:<workspaceId>:<name>` with the workspace id
 * as this client already knows it. The wire uses the same host topic names.
 *
 * No runtime React here: server code value-imports `/web` and `/native`, where react is an optional peer.
 * A view reads a topic as render state with
 * `useSyncExternalStore((listener) => subscribeHubRevision(topic, listener), () => hubRevision(topic))`.
 */
import { Store } from '@tanstack/store';

import { poRevisionsFromWire } from '../../../schemas/pluginProtocol';
import { requireCurrentRevisionKey } from '../../../services/scopeInput';

/** Topics by the socket that delivered them, so one host's reconnect never clears another's. */
const store = new Store<Readonly<Record<string, Readonly<Record<string, number>>>>>({});

/** The topic of host-wide data such as remote access; `hostId` only where one client holds several hosts. */
export function hostRevisionTopic(name: string, hostId?: string): string {
  return hostId === undefined ? `host:${name}` : `${hostId}/host:${name}`;
}

/** The topic of one workspace's data, keyed by the workspace id this client uses. */
export function workspaceRevisionTopic(workspaceId: string, name: string): string {
  return `workspace:${workspaceId}:${name}`;
}

/** Replaces every topic one socket delivered. Called by the host shell, never by a plugin. */
export function setHubRevisions(source: string, revisions: Readonly<Record<string, number>>): void {
  store.setState((state) => ({ ...state, [source]: poRevisionsFromWire(revisions) }));
}

/** The topic's counter, 0 until the host first raises it or when the host cannot push. */
export function hubRevision(topic: string): number {
  const key = requireCurrentRevisionKey(topic);
  for (const revisions of Object.values(store.state)) {
    const value = revisions[key];
    if (value !== undefined) return value;
  }
  return 0;
}

/** Calls `listener` whenever the topic's counter moves. */
export function subscribeHubRevision(topic: string, listener: () => void): () => void {
  let current = hubRevision(topic);
  const { unsubscribe } = store.subscribe(() => {
    const next = hubRevision(topic);
    if (next === current) return;
    current = next;
    listener();
  });
  return unsubscribe;
}
