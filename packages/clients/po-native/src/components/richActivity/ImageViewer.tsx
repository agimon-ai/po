import { useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import { useEffect, useRef, useState } from 'react';
import { Image, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** Two taps closer together than this are one double-tap. */
const DOUBLE_TAP_MS = 300;
const MAX_ZOOM = 4;
/** Until the image reports its size, hold a common photo shape so the stage does not jump from nothing. */
const PLACEHOLDER_RATIO = 16 / 10;

export interface ImageViewerProps {
  /** A validated `data:` URI; the viewer never fetches. */
  uri: string;
  /** What the image is, for assistive technology. */
  label: string;
  onSize?: (size: { width: number; height: number }) => void;
}

/** One raster image, edge to edge on a quiet stage. iOS pinches to zoom, and a double-tap returns to fit. */
export function ImageViewer({ uri, label, onSize }: ImageViewerProps) {
  const t = useT();
  const [ratio, setRatio] = useState<number>();
  // Remounting the scroll view is the way back to fit: its zoom scale is iOS-only and uncontrolled.
  const [fit, setFit] = useState(0);
  const lastTap = useRef(0);
  const zooms = Platform.OS === 'ios';
  // getSize reads the decoded size on every platform; a load event carries it only natively.
  useEffect(() => {
    let live = true;
    Image.getSize(
      uri,
      (width, height) => {
        if (!live || width <= 0 || height <= 0) return;
        setRatio(width / height);
        onSize?.({ width, height });
      },
      // An undecodable image keeps the placeholder shape; the platform draws nothing in it.
      () => {},
    );
    return () => {
      live = false;
    };
  }, [uri, onSize]);
  return (
    <View style={styles.stage}>
      <ScrollView
        key={fit}
        style={styles.zoom}
        contentContainerStyle={styles.content}
        maximumZoomScale={MAX_ZOOM}
        minimumZoomScale={1}
        centerContent
        bouncesZoom
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
      >
        <Pressable
          accessibilityRole="image"
          accessibilityLabel={label}
          onPress={() => {
            const now = Date.now();
            if (now - lastTap.current < DOUBLE_TAP_MS) {
              lastTap.current = 0;
              setFit((value) => value + 1);
            } else lastTap.current = now;
          }}
        >
          <Image
            source={{ uri }}
            resizeMode="contain"
            style={[styles.image, { aspectRatio: ratio ?? PLACEHOLDER_RATIO }]}
          />
        </Pressable>
      </ScrollView>
      {zooms ? (
        <Text style={styles.hint}>{t('native.imageViewer.hint', 'Pinch to zoom · double-tap to fit')}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stage: { flex: 1, backgroundColor: theme.colors.deep },
  zoom: { flex: 1 },
  content: { flexGrow: 1, justifyContent: 'center' },
  image: { width: '100%' },
  hint: {
    alignSelf: 'center',
    paddingVertical: theme.spacing(3),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
}));
