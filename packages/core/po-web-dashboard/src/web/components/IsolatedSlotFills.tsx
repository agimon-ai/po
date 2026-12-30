import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createElement, Fragment, type ReactNode, useState } from 'react';

import { recordWebPluginRenderFailure } from '../lib/pluginRegistry';
import { fillBoundaryKey, pluginSlotFills } from '../lib/pluginSlotProps';
import { ToolRendererBoundary } from '../lib/ToolRendererBoundary';

/**
 * Renders every component fill registered for `slot` behind its own session-scoped
 * `ToolRendererBoundary`. When a throwing fill sits beside healthy siblings it is
 * omitted silently; when every registered fill throws, `fallback` renders instead
 * of an empty card body. Cleanly returning `null` never triggers `fallback`.
 */
export function IsolatedSlotFills({
  slot,
  sessionId,
  workspaceId,
  slotProps,
  fallback = null,
}: {
  slot: string;
  sessionId: string | null;
  workspaceId?: string;
  slotProps: WebPluginSlotProps;
  fallback?: ReactNode;
}): ReactNode {
  const fills = pluginSlotFills(slot, sessionId, workspaceId).filter((fill) => fill.component !== undefined);
  const scopeKey = `${sessionId ?? '__host__'}:${workspaceId ?? ''}:${slot}`;
  const [failed, setFailed] = useState<{ scope: string; keys: Readonly<Record<string, boolean>> }>({
    scope: scopeKey,
    keys: {},
  });
  const activeFailed = failed.scope === scopeKey ? failed.keys : {};

  if (fills.length === 0) return null;

  const entries = fills.map((fill) => {
    const component = fill.component!;
    const toolName = `${fill.pluginId}:${fill.id}`;
    const key = fillBoundaryKey(sessionId, slot, toolName, component);
    return { fill, component, toolName, key };
  });

  const allFailed = entries.every((entry) => activeFailed[entry.key] === true);

  return createElement(
    Fragment,
    null,
    ...entries.map(({ fill, component, toolName, key }) =>
      createElement(ToolRendererBoundary, {
        key,
        toolName,
        onError: () => {
          recordWebPluginRenderFailure(fill.pluginId, fill.id, slot);
          setFailed((previous) => ({
            scope: scopeKey,
            keys: { ...(previous.scope === scopeKey ? previous.keys : {}), [key]: true },
          }));
        },
        children: (isFailed: boolean) => (isFailed ? null : createElement(component, slotProps)),
      }),
    ),
    allFailed ? fallback : null,
  );
}
