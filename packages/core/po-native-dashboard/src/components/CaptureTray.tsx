import { useT } from '@agimon-ai/po-core/native';
import type { ComposerCapture } from '@agimon-ai/po-core/web';
import { CloseIcon, fontOf, ImageIcon } from '@agimon-ai/po-native-components';
import { Image, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

const TILE = 64;
const REMOVE = 22;

export interface CaptureTrayProps {
  captures: readonly ComposerCapture[];
  /** Shows the Paste tile first; omit it when there is nothing to paste or no room left. */
  onPaste?: () => void;
  onRemove: (capture: ComposerCapture) => void;
}

/** The images staged for the next message as thumbnails, led by a Paste tile while the clipboard holds one. */
export function CaptureTray({ captures, onPaste, onRemove }: CaptureTrayProps) {
  const t = useT();
  if (!onPaste && captures.length === 0) return null;
  return (
    <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerStyle={styles.tray}>
      {onPaste ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('nativeDashboard.captureTray.pasteImage', 'Paste image')}
          onPress={onPaste}
          style={({ pressed }) => [styles.tile, styles.paste, pressed && styles.pressed]}
        >
          <ImageIcon size={20} color="magenta" />
          <Text style={styles.pasteText}>{t('nativeDashboard.captureTray.paste', 'Paste')}</Text>
        </Pressable>
      ) : null}
      {captures.map((capture) => (
        <View key={`${capture.context.source}:${capture.context.id}`} style={styles.tile}>
          <Image
            source={{ uri: `data:${capture.mimeType};base64,${capture.data}` }}
            style={styles.image}
            accessibilityLabel={capture.context.label}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('nativeDashboard.captureTray.remove', 'Remove {label}', {
              label: capture.context.label,
            })}
            onPress={() => onRemove(capture)}
            // The visible dot is small; the slop keeps a 44pt target.
            hitSlop={(44 - REMOVE) / 2}
            style={styles.remove}
          >
            <CloseIcon size={12} color="bg" />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  tray: { gap: theme.spacing(2), paddingTop: theme.spacing(1.5), paddingRight: theme.spacing(1.5) },
  tile: {
    width: TILE,
    height: TILE,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  paste: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(1),
    borderStyle: 'dashed',
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  pressed: { opacity: 0.7 },
  pasteText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.magenta,
  },
  image: { width: '100%', height: '100%', borderRadius: theme.borderRadius.lg - 1 },
  remove: {
    position: 'absolute',
    top: -theme.spacing(1.5),
    right: -theme.spacing(1.5),
    width: REMOVE,
    height: REMOVE,
    borderRadius: REMOVE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.hi,
  },
}));
