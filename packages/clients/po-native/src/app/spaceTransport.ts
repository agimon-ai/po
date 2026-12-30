import type { ApiTransport, SpaceTransportBinding } from '@agimon-ai/po-core/native';
import { splitHostId } from '@agimon-ai/po-web-dashboard/core';

export interface NativeSpaceHostEntry<THost extends { id: string } = { id: string }> {
  readonly host: THost;
}

/**
 * Resolves the owning host ID for a native plugin page route.
 * Qualified routes (`<hostId>/<pageId>`) strictly bind to the named host without falling back.
 * Unqualified routes (such as `'space'`) fall back to the fill's host, the active session host, or a sole paired host.
 */
export function resolveNativeSpaceHostId(input: {
  pageId: string;
  pluginId?: string;
  hostStates: readonly NativeSpaceHostEntry[];
  activeHostId?: string;
}): string | undefined {
  const owner = splitHostId(input.pageId);
  if (owner) return owner.hostId;
  const fillHost = input.pluginId ? splitHostId(input.pluginId)?.hostId : undefined;
  if (fillHost) return fillHost;
  return input.activeHostId ?? (input.hostStates.length === 1 ? input.hostStates[0]?.host.id : undefined);
}

/**
 * Builds a fail-closed `SpaceTransportBinding` for `hostId` only when that host is present in `hostStates`.
 * Unpaired or missing hosts return `undefined` so Space never issues requests to a different host.
 */
export function resolveNativeSpaceTransport<THost extends { id: string }>(input: {
  hostId: string | undefined;
  hostStates: readonly NativeSpaceHostEntry<THost>[];
  transportForHost: (hostId: string) => ApiTransport;
  hostDisplayName: (host: THost) => string;
}): SpaceTransportBinding | undefined {
  if (!input.hostId) return undefined;
  const entry = input.hostStates.find(({ host }) => host.id === input.hostId);
  if (!entry) return undefined;
  return {
    hostId: entry.host.id,
    hostLabel: input.hostDisplayName(entry.host),
    request: input.transportForHost(entry.host.id),
  };
}
