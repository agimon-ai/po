import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, PaletteIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Image, Pressable, View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { GalleryProps } from './galleryRows';

export function ActivityGallery({
  rows,
  activeId,
  frameId,
  loaded,
  onToggle,
  onSelect,
  onOpen,
  onRetry,
}: GalleryProps) {
  const t = useT();
  const subsystem = rows.every((row) => row.subsystem === rows[0]?.subsystem) ? rows[0]?.subsystem : undefined;
  return (
    <View style={styles.panel}>
      <View style={styles.row}>
        <PaletteIcon color="hi" />
        <Text style={[styles.name, styles.title]}>{t('styleSystem.ui.styleSystem', 'Style system')}</Text>
        {subsystem && <Text style={styles.chip}>{subsystem}</Text>}
      </View>
      {rows.map((row) => {
        const active = activeId === row.id;
        return (
          <View key={row.id} style={styles.item}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: active }}
              onPress={() => onToggle(row.id)}
              style={styles.row}
            >
              {row.src && <Image source={{ uri: row.src }} style={styles.image} />}
              <Text style={styles.name}>
                {row.name}
                {!subsystem && row.subsystem && <Text style={styles.caption}>{' · ' + row.subsystem}</Text>}
              </Text>
              <Text style={[styles.chip, active && styles.mark]}>{row.status}</Text>
            </Pressable>
            {active && (
              <View style={styles.detail}>
                <Text style={styles.caption}>
                  {row.scheme} ·{' '}
                  {row.frames.length === 1
                    ? t('styleSystem.ui.oneFrame', '1 frame')
                    : t('styleSystem.ui.frameCount', '{count} frames', { count: row.frames.length })}
                </Text>
                <View style={[styles.row, styles.strip]}>
                  {row.frames.map((frame) => {
                    const src = frame.src ?? loaded[frame.id];
                    return (
                      <Pressable
                        key={frame.id}
                        style={styles.frame}
                        accessibilityRole="button"
                        accessibilityState={{ selected: frame.id === frameId }}
                        onPress={() => onSelect(frame.id)}
                      >
                        {src ? (
                          <Image
                            source={{ uri: src }}
                            style={[
                              styles.thumb,
                              frame.id === frameId && styles.focus,
                              frame.pressed && styles.pressed,
                            ]}
                          />
                        ) : (
                          <Text style={styles.caption}>
                            {src === null
                              ? t('styleSystem.ui.unavailable', 'Unavailable')
                              : t('styleSystem.ui.loading', 'Loading')}
                          </Text>
                        )}
                        <Text style={styles.caption}>{frame.label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
                {Object.values(loaded).includes(null) && (
                  <Button variant="outline" size="lg" onPress={onRetry}>
                    {t('styleSystem.ui.tryAgain', 'Try again')}
                  </Button>
                )}
                <Button variant="primary" size="lg" onPress={onOpen}>
                  {t('styleSystem.ui.openReview', 'Open review')}
                </Button>
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}
const styles = StyleSheet.create((t: PoNativeTheme) => ({
  panel: {
    borderWidth: 1,
    borderColor: t.colors.border,
    borderRadius: t.borderRadius.lg,
    backgroundColor: t.colors.panel,
  },
  row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: t.spacing(2), padding: t.spacing(3) },
  item: { borderTopWidth: 1, borderColor: t.colors.border },
  name: {
    flex: 1,
    fontFamily: fontOf(t.fontFamily.sans),
    fontSize: t.fontSize.sm,
    fontWeight: t.fontWeight.semibold,
    color: t.colors.hi,
  },
  title: { fontSize: t.fontSize.lg },
  chip: {
    fontSize: t.fontSize.xs,
    color: t.colors.hi,
    borderRadius: t.borderRadius.md,
    paddingHorizontal: t.spacing(2),
    paddingVertical: t.spacing(1),
    backgroundColor: t.colors.rail,
  },
  mark: { backgroundColor: t.colors.selected, color: t.colors['on-selected'] },
  image: { width: 48, height: 32, borderRadius: t.borderRadius.sm },
  detail: { paddingHorizontal: t.spacing(3), paddingBottom: t.spacing(3) },
  caption: { fontSize: t.fontSize.sm, color: t.colors.dim },
  strip: { flexWrap: 'wrap' },
  frame: { minWidth: 64, minHeight: 44, flex: 1, gap: t.spacing(1) },
  focus: { borderWidth: 2, borderColor: t.colors.selected },
  pressed: { transform: [{ scale: 0.95 }] },
  thumb: { width: '100%', aspectRatio: 1.6, borderRadius: t.borderRadius.sm },
}));
