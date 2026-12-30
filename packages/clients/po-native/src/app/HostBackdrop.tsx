import { nativeSlotProps } from '@agimon-ai/po-native-dashboard';
import {
  HOST_SLOTS,
  resolveBackdrop,
  splitHostId,
  subscribeWebPluginRegistry,
  ToolRendererBoundary,
  webPluginRegistryForHost,
  webPluginRegistryRevision,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { type ComponentType, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';

import { backdropChoiceStore } from './backdropChoice';
import type { HostRuntimeState } from './hostRuntimes';

type BackdropFill = ReturnType<ReturnType<typeof webPluginRegistryForHost>['hostSlotFills']>[number];

/**
 * The one background to draw, never a stack: the chosen `backdrop` fill from any of the person's
 * computers, else Po's eucalyptus, else none; `none` draws none. Global only, so switching sessions
 * never restarts it.
 */
export function useBackdropFills(hostStates: readonly HostRuntimeState[]): readonly BackdropFill[] {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const configured = useStore(backdropChoiceStore, (state) => state.value);
  const seen = new Set<string>();
  const fills = hostStates.flatMap(({ host }) =>
    webPluginRegistryForHost(host.id)
      .hostSlotFills(HOST_SLOTS.backdrop)
      .filter((fill) => {
        const key = JSON.stringify([splitHostId(fill.pluginId)?.localId ?? fill.pluginId, fill.id]);
        if (fill.component === undefined || seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
  );
  const shown = resolveBackdrop(fills, configured);
  return shown === undefined ? [] : [shown];
}

/**
 * Draws behind every screen and never takes a touch. A fill that throws drops out on its own;
 * the app stays as it was.
 */
export function HostBackdrop({ fills }: { fills: readonly BackdropFill[] }) {
  if (fills.length === 0) return null;
  const props = nativeSlotProps(null, {}, () => undefined);
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      {fills.map((fill) => {
        const Backdrop = fill.component as ComponentType<typeof props>;
        return (
          <ToolRendererBoundary key={`${fill.pluginId}:${fill.id}`} toolName={fill.id}>
            {(failed) => (failed ? null : <Backdrop {...props} />)}
          </ToolRendererBoundary>
        );
      })}
    </View>
  );
}
