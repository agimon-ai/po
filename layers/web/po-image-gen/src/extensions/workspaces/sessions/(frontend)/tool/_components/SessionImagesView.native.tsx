import { useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useState } from 'react';
import { Image, ScrollView, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface ImageTile {
  id: string;
  label: string;
  /** A `data:image/png;base64,` URI, never a remote URL. */
  src?: string;
}

export interface FittedImageProps {
  src: string;
  accessibilityLabel?: string;
  maxHeight?: number;
}

/** Full width at the PNG's own aspect ratio, so it is never letterboxed. */
export function FittedImage({ src, accessibilityLabel, maxHeight }: FittedImageProps) {
  const [aspectRatio, setAspectRatio] = useState(1);
  useEffect(() => {
    let live = true;
    // getSize works on React Native and React Native Web alike; onLoad's event shape differs.
    // An unreadable image keeps the square and shows nothing worse than before.
    Image.getSize(src, (width, height) => {
      if (live && width > 0 && height > 0) setAspectRatio(width / height);
    });
    return () => {
      live = false;
    };
  }, [src]);
  return (
    <Image
      source={{ uri: src }}
      accessibilityLabel={accessibilityLabel}
      resizeMode="contain"
      style={[styles.fittedImage, { aspectRatio, maxHeight }]}
    />
  );
}

export interface ImageViewerViewProps {
  image: ImageTile;
}

/** The full image with its title. Read only: native has no Author feedback panel yet. */
export function ImageViewerView({ image }: ImageViewerViewProps) {
  const t = useT();
  return (
    <ScrollView testID="session-image-viewer" contentContainerStyle={styles.viewer}>
      <Text accessibilityRole="header" numberOfLines={1} style={[styles.sans, styles.heading]}>
        {image.label}
      </Text>
      {image.src ? (
        <FittedImage src={image.src} accessibilityLabel={image.label} />
      ) : (
        <Text accessibilityRole="alert" style={[styles.sans, styles.error]}>
          {t('imageGen.cannotLoad', 'This image could not be loaded.')}
        </Text>
      )}
      <Text style={[styles.sans, styles.dim]}>{t('imageGen.original', 'Original image, read only.')}</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
  viewer: { gap: theme.spacing(3), padding: theme.spacing(4) },
  heading: {
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  fittedImage: { width: '100%', borderRadius: theme.borderRadius.md },
}));
