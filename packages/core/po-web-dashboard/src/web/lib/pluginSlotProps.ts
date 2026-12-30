import { t } from '@agimon-ai/po-core/web';
import type {
  ComposerCapture,
  SlotDataFill,
  SlotDeclaration,
  TransientTab,
  WebPluginContextItem,
  WebPluginSlotProps,
  WebPluginContextInventoryItem,
  WebPluginSessionContext,
} from '@agimon-ai/po-core/web';
import { createElement, type ReactNode } from 'react';

import { fileTabForPath } from './composition';
import { defaultHostId, splitHostId } from './hostIdentity';
import {
  HOST_SLOTS,
  hostSlotFills,
  hostSlotFillsForHost,
  pluginContextActions,
  pluginMcpAppRenderer,
  recordWebPluginRenderFailure,
  slotFills,
  webPluginRegistryForHost,
  webPluginRegistryRevision,
  workspaceSlotFills,
} from './pluginRegistry';
import { renderSessionActivity } from './sessionActivityRenderer';
import { renderSessionTranscript } from './sessionTranscriptRenderer';
import { renderThread } from './threadRenderer';
import { ToolRendererBoundary } from './ToolRendererBoundary';
import { sendFrame } from './transport';
const fillComponentIds = new WeakMap<object, number>();
let nextFillComponentId = 1;

function fillComponentId(component: object): number {
  const existing = fillComponentIds.get(component);
  if (existing !== undefined) return existing;
  const assigned = nextFillComponentId++;
  fillComponentIds.set(component, assigned);
  return assigned;
}

/**
 * Session- and component-scoped React key for a plugin fill boundary.
 * Stays stable across unrelated registry revision bumps inside the same session,
 * while remounting cleanly on session retargeting or component replacement.
 */
export function fillBoundaryKey(sessionId: string | null, slot: string, toolName: string, component: object): string {
  return `${sessionId ?? '__host__'}:${slot}:${toolName}:${fillComponentId(component)}`;
}

/** The id-only session context a plugin sees, from the hub's summary of the target session. */
export function pluginSessionContext(
  sessionId: string | null,
  summary: { workspaceId?: string; parentSessionId?: string; sessionProvenance?: string } | undefined,
): WebPluginSessionContext | undefined {
  if (sessionId === null || summary === undefined) return undefined;
  return {
    sessionId,
    ...(summary.workspaceId === undefined ? {} : { workspaceId: summary.workspaceId }),
    ...(summary.parentSessionId === undefined ? {} : { parentSessionId: summary.parentSessionId }),
    ...(summary.sessionProvenance === undefined ? {} : { provenance: summary.sessionProvenance }),
  };
}

/** Explicit scopes never inherit the unrelated focused session or workspace's fills. */
export function pluginSlotFills(slot: string, sessionId: string | null, workspaceId?: string) {
  if (workspaceId === undefined) {
    if (sessionId !== null) return slotFills(slot, sessionId);
    const fills = hostSlotFills(slot);
    if (slot !== HOST_SLOTS.rail) return fills;
    const defaultSpace = hostSlotFillsForHost(HOST_SLOTS.rail, defaultHostId()).find(
      (fill) => fill.id === 'space' || fill.pluginId === 'space' || splitHostId(fill.pluginId)?.localId === 'space',
    );
    if (!defaultSpace) return fills;
    const others = fills.filter(
      (fill) => !(fill.id === 'space' || fill.pluginId === 'space' || splitHostId(fill.pluginId)?.localId === 'space'),
    );
    return [...others, defaultSpace].sort(
      (left, right) =>
        left.order - right.order || left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id),
    );
  }
  const host = splitHostId(workspaceId);
  const hostFills =
    host === undefined || host.hostId === defaultHostId()
      ? hostSlotFills(slot)
      : webPluginRegistryForHost(host.hostId).hostSlotFills(slot);
  const own = workspaceSlotFills(workspaceId, slot);
  const fills = new Map([...hostFills, ...own].map((fill) => [JSON.stringify([fill.pluginId, fill.id]), fill]));
  return [...fills.values()].sort(
    (left, right) =>
      left.order - right.order || left.pluginId.localeCompare(right.pluginId) || left.id.localeCompare(right.id),
  );
}

/**
 * A wrap region: its fills fold around the host's own part, the first fill outermost. Each fill
 * receives the part as it renders without that fill in `children`, so it may decorate or replace
 * it. A fill that throws renders those children instead: a broken customisation drops out and the
 * region stays. Shared by the cockpit and the phone, which reuse these slot props.
 */
export function renderRegion(
  slot: string,
  inner: ReactNode,
  props: WebPluginSlotProps,
  sessionId: string | null,
  workspaceId?: string,
): ReactNode {
  const revision = webPluginRegistryRevision();
  return pluginSlotFills(slot, sessionId, workspaceId).reduceRight<ReactNode>((children, fill) => {
    const component = fill.component;
    if (component === undefined) return children;
    const toolName = `${fill.pluginId}:${fill.id}`;
    return createElement(ToolRendererBoundary, {
      key: `${toolName}:${revision}`,
      toolName,
      children: (failed: boolean) => {
        if (failed) {
          recordWebPluginRenderFailure(fill.pluginId, fill.id, slot);
          return children;
        }
        return createElement(component, { ...props, children });
      },
    });
  }, inner);
}

/** The host's hold on the focused session's runtime tabs, bound in by the caller that owns the store. */
export interface TransientTabActions {
  open: (tab: TransientTab) => void;
  close: (tabId: string) => void;
}

/**
 * The one place the props every plugin component receives are built. The
 * same object is handed to every fill a slot renders, so a fill that is
 * itself a slot owner can render its own slots with it.
 */
export function pluginSlotProps(
  sessionId: string | null,
  openTab: (tabId: string | null) => void,
  statuses: Readonly<Record<string, string>>,
  tabs: TransientTabActions,
  appendComposerDraft: (text: string) => void,
  attachComposerContext: (item: WebPluginContextItem) => void,
  attachComposerCapture: (capture: ComposerCapture) => void = () => undefined,
  contextInventory: readonly WebPluginContextInventoryItem[] = [],
  submitCapture?: (capture: ComposerCapture) => Promise<void>,
  sessionReservationId?: string,
  workspaceId?: string,
  transcriptEntry?: WebPluginSlotProps['transcriptEntry'],
): WebPluginSlotProps {
  const props: WebPluginSlotProps = {
    sessionId,
    ...(transcriptEntry === undefined ? {} : { transcriptEntry }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(sessionReservationId === undefined ? {} : { sessionReservationId }),
    openTab,
    openTransientTab: tabs.open,
    closeTransientTab: tabs.close,
    // Asked per render rather than bound to a snapshot: which plugin claims a
    // path is a property of what is installed, and the answer is cheap.
    fileTabFor: (path, targetSessionId) => fileTabForPath(targetSessionId ?? sessionId, path),
    appendComposerDraft,
    attachComposerContext,
    attachComposerCapture,
    ...(submitCapture === undefined ? {} : { submitCapture }),
    contextActionsFor(item) {
      return pluginContextActions(sessionId).flatMap((action) =>
        action.kinds.includes(item.kind)
          ? [
              {
                id: `${action.pluginId}.${action.id}`,
                label: action.translateLabel?.(t) ?? action.label,
                ...(action.detail === undefined && action.translateDetail === undefined
                  ? {}
                  : { detail: action.translateDetail?.(t) ?? action.detail }),
                run: () =>
                  action.run({
                    item,
                    sessionId,
                    openTab,
                    openTransientTab: tabs.open,
                    sendSessionFrame: sendFrame,
                  }),
              },
            ]
          : [],
      );
    },
    sendSessionFrame: sendFrame,
    statuses,
    contextInventory,
    renderMcpApp: (request) => pluginMcpAppRenderer(sessionId)?.(request) ?? null,
    renderThread(threadId, options): ReactNode {
      return sessionId === null ? null : renderThread(sessionId, threadId, options);
    },
    renderSessionActivity(): ReactNode {
      return sessionId === null ? null : renderSessionActivity(sessionId, () => openTab(null));
    },
    renderSessionTranscript(targetSessionId, options): ReactNode {
      return renderSessionTranscript(targetSessionId, options);
    },
    // Each fill renders behind its own boundary, so one plugin that throws leaves its siblings and the host standing.
    renderSlot(slot): ReactNode {
      return pluginSlotFills(slot, sessionId, workspaceId).flatMap((fill) => {
        const component = fill.component;
        if (component === undefined) return [];
        const toolName = `${fill.pluginId}:${fill.id}`;
        return [
          createElement(ToolRendererBoundary, {
            key: fillBoundaryKey(sessionId, slot, toolName, component),
            toolName,
            onError: () => recordWebPluginRenderFailure(fill.pluginId, fill.id, slot),
            children: (failed: boolean) => (failed ? null : createElement(component, props)),
          }),
        ];
      });
    },
    slotData<Data>(declaration: SlotDeclaration<Data>): readonly SlotDataFill<Data>[] {
      return pluginSlotFills(declaration.slot, sessionId, workspaceId).flatMap((fill) =>
        fill.data === undefined
          ? []
          : [{ pluginId: fill.pluginId, id: fill.id, order: fill.order, data: fill.data as Data }],
      );
    },
  };
  return props;
}
