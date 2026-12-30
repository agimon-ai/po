import { useT } from '@agimon-ai/po-core/native';
import { ChevronRightIcon, fontOf, type IconProps, Panel, PanelHeader } from '@agimon-ai/po-native-components';
import { ToolRendererBoundary } from '@agimon-ai/po-web-dashboard/core';
import { type ComponentType, type ReactNode, useState } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { homeTileColumns, type HomeTileSize, placeTiles } from './homeApps';

export interface NativeDashboardTile {
  key: string;
  size?: HomeTileSize;
  title?: string;
  /** Supplying host display name shown once on multi-host Home tiles. */
  hostLabel?: string;
  Icon?: ComponentType<IconProps>;
  onOpen?: () => void;
  body: ReactNode;
  /** Published Home cards keep their own chrome and intrinsic content height. */
  legacy?: boolean;
}

/** Host-owned tile layout, shared by Home and workspace surfaces. */
export function DashboardTiles({ tiles }: { tiles: readonly NativeDashboardTile[] }) {
  const t = useT();
  const { theme } = useUnistyles();
  const window = useWindowDimensions();
  const [width, setWidth] = useState<number>();
  const [measured, setMeasured] = useState<Record<string, { width: number; height: number }>>({});
  const availableWidth = width ?? Math.max(1, window.width - theme.spacing(8));
  const columns = homeTileColumns(availableWidth);
  const stacked = columns === 1;
  const gap = theme.spacing(3);
  const cellWidth = Math.max(1, (availableWidth - gap * (columns - 1)) / columns);
  const placements = placeTiles(
    tiles.map((tile) => tile.size ?? 'small'),
    columns,
  );
  const rows = placements.reduce((count, item) => Math.max(count, item.row + item.rowSpan), 0);
  const rowHeights = Array.from({ length: rows }, () => theme.spacing(36));
  placements.forEach((item, index) => {
    const tileWidth = cellWidth * item.columnSpan + gap * (item.columnSpan - 1);
    const held = measured[tiles[index]!.key];
    if (!held || Math.abs(held.width - tileWidth) > 1) return;
    const perRow = (held.height - gap * (item.rowSpan - 1)) / item.rowSpan;
    for (let row = item.row; row < item.row + item.rowSpan; row++) rowHeights[row] = Math.max(rowHeights[row]!, perRow);
  });
  const offsets = [0];
  rowHeights.forEach((height) => offsets.push(offsets[offsets.length - 1]! + height + gap));
  return (
    <View
      onLayout={(event) => {
        const next = event.nativeEvent.layout.width;
        if (next > 0 && next !== width) setWidth(next);
      }}
      style={stacked ? styles.stack : [styles.grid, { height: Math.max(0, offsets[rows]! - gap) }]}
    >
      {tiles.map((tile, index) => {
        const item = placements[index]!;
        const tileWidth = cellWidth * item.columnSpan + gap * (item.columnSpan - 1);
        const minHeight = offsets[item.row + item.rowSpan]! - offsets[item.row]! - gap;
        return (
          <View
            key={tile.key}
            style={
              stacked
                ? styles.stackTile
                : [
                    styles.tile,
                    { left: item.column * (cellWidth + gap), top: offsets[item.row], width: tileWidth, minHeight },
                  ]
            }
            onLayout={(event) => {
              if (stacked) return;
              const height = Math.ceil(event.nativeEvent.layout.height);
              setMeasured((current) => {
                const held = current[tile.key];
                return held?.height === height && held.width === tileWidth
                  ? current
                  : { ...current, [tile.key]: { width: tileWidth, height } };
              });
            }}
          >
            <ToolRendererBoundary toolName={tile.title ?? tile.key}>
              {(failed) =>
                failed ? (
                  <Panel style={stacked ? undefined : styles.frame}>
                    <Text style={styles.failure}>{t('native.tiles.failed', 'This tile could not be shown.')}</Text>
                  </Panel>
                ) : tile.legacy ? (
                  tile.body
                ) : (
                  <Panel style={stacked ? undefined : [styles.frame, { minHeight }]}>
                    {tile.onOpen ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('native.tiles.open', 'Open {name}', {
                          name: tile.title ?? t('native.tiles.tile', 'tile'),
                        })}
                        onPress={tile.onOpen}
                      >
                        <TileHeading tile={tile} />
                      </Pressable>
                    ) : (
                      <TileHeading tile={tile} />
                    )}
                    <View style={[styles.body, stacked && styles.stackBody]}>{tile.body}</View>
                  </Panel>
                )
              }
            </ToolRendererBoundary>
          </View>
        );
      })}
    </View>
  );
}

function TileHeading({ tile: { title, hostLabel, Icon, onOpen } }: { tile: NativeDashboardTile }) {
  return (
    <PanelHeader style={styles.heading}>
      {Icon ? <Icon size={18} color="dim" /> : null}
      <Text style={styles.title}>{title}</Text>
      {hostLabel ? (
        <View style={styles.hostBadge}>
          <Text style={styles.hostBadgeText} numberOfLines={1}>
            {hostLabel}
          </Text>
        </View>
      ) : null}
      {onOpen ? <ChevronRightIcon size={18} color="dim" /> : null}
    </PanelHeader>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { alignSelf: 'stretch', gap: theme.spacing(3) },
  stackTile: { alignSelf: 'stretch' },
  stackBody: { flex: 0, flexBasis: 'auto' },
  grid: { position: 'relative', alignSelf: 'stretch' },
  tile: { position: 'absolute' },
  frame: { flex: 1 },
  heading: { minHeight: 44, paddingVertical: theme.spacing(2) },
  title: {
    flex: 1,
    flexShrink: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  hostBadge: {
    maxWidth: 140,
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(0.5),
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  hostBadgeText: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: theme.fontWeight.medium,
  },
  body: { flex: 1, padding: theme.spacing(3), borderTopWidth: 1, borderTopColor: theme.colors['border-soft'] },
  failure: {
    padding: theme.spacing(3),
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
}));
