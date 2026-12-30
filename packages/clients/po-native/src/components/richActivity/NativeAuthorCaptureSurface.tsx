import { useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import { useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { PixelRatio, Platform, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { captureRef, releaseCapture } from 'react-native-view-shot';

import { authorImageSize, readAuthorImage } from './authorMediaFiles';
import {
  assertAuthorActive,
  authorCaptureSize,
  authorMediaError,
  validateAuthorSession,
  type AuthorEncodedImage,
} from './authorMediaValidation';

export interface AuthorCaptureOptions {
  format?: 'png' | 'jpeg';
  quality?: number;
  maxSize?: number;
  maxBytes?: number;
}
export type AuthorCapture = (options?: AuthorCaptureOptions) => Promise<AuthorEncodedImage>;
export interface NativeAuthorCaptureProps {
  expectedSessionId: string;
  sessionId: string;
  children: ReactNode;
  signal?: AbortSignal;
  onReady: (capture: AuthorCapture | undefined) => void;
  onError?: (message: string) => void;
}
/** Captures native children only. A handed-out capture function expires on layout/content/session changes. */
export function NativeAuthorCaptureSurface(props: NativeAuthorCaptureProps) {
  const t = useT();
  const surface = useRef<ComponentRef<typeof View>>(null);
  const mounted = useRef(false);
  const busy = useRef(false);
  const [layout, setLayout] = useState({ width: 0, height: 0 });
  const [error, setError] = useState('');
  const [aborted, setAborted] = useState(props.signal?.aborted ?? false);
  const identity = useMemo(
    () => ({}),
    [props.expectedSessionId, props.sessionId, props.children, props.signal, layout],
  );
  const current = useRef(identity);
  current.current = identity;
  const callbacks = useRef(props);
  callbacks.current = props;
  let sessionError = '';
  try {
    validateAuthorSession(props.expectedSessionId, props.sessionId);
  } catch (reason) {
    sessionError = authorMediaError(reason);
  }
  useEffect(() => {
    mounted.current = true;
    setAborted(props.signal?.aborted ?? false);
    const abort = () => setAborted(true);
    props.signal?.addEventListener('abort', abort, { once: true });
    return () => {
      mounted.current = false;
      props.signal?.removeEventListener('abort', abort);
    };
  }, [props.signal]);
  useEffect(() => {
    const guard = () => {
      assertAuthorActive(props.signal);
      validateAuthorSession(props.expectedSessionId, props.sessionId);
      if (
        !mounted.current ||
        current.current !== identity ||
        !surface.current ||
        layout.width <= 0 ||
        layout.height <= 0
      )
        throw new Error('The capture surface is not ready or has changed.');
    };
    const capture: AuthorCapture = async ({
      format = 'png',
      quality = 1,
      maxSize = 1600,
      maxBytes = 2 * 1024 * 1024,
    } = {}) => {
      let uri: string | undefined;
      let acquired = false;
      try {
        guard();
        if (busy.current) throw new Error('A capture is already in progress.');
        if (
          !['png', 'jpeg'].includes(format) ||
          !Number.isFinite(quality) ||
          quality < 0 ||
          quality > 1 ||
          !Number.isSafeInteger(maxSize) ||
          maxSize < 1 ||
          maxSize > 4096 ||
          !Number.isSafeInteger(maxBytes) ||
          maxBytes < 1 ||
          maxBytes > 32 * 1024 * 1024
        )
          throw new Error('Invalid capture encoding options.');
        const density = PixelRatio.get();
        const size = authorCaptureSize(
          Math.ceil(layout.width * density),
          Math.ceil(layout.height * density),
          maxSize,
          Platform.OS === 'ios' ? density : 1,
        );
        busy.current = true;
        acquired = true;
        uri = await captureRef(surface, {
          format: format === 'jpeg' ? 'jpg' : 'png',
          quality,
          ...size,
          result: 'tmpfile',
          handleGLSurfaceViewOnAndroid: true,
        });
        guard();
        const encodedSize = await authorImageSize(uri);
        guard();
        if (Math.max(encodedSize.width, encodedSize.height) > maxSize)
          throw new Error('The capture exceeds its dimension limit.');
        const result = await readAuthorImage(
          uri,
          format === 'png' ? 'image/png' : 'image/jpeg',
          encodedSize.width,
          encodedSize.height,
          maxBytes,
        );
        guard();
        setError('');
        return result;
      } catch (reason) {
        if (mounted.current && current.current === identity && !props.signal?.aborted) {
          const message = authorMediaError(reason);
          setError(message);
          callbacks.current.onError?.(message);
        }
        throw reason;
      } finally {
        if (uri) releaseCapture(uri);
        if (acquired) busy.current = false;
      }
    };
    const notify = props.onReady;
    notify(!sessionError && !aborted && layout.width > 0 && layout.height > 0 ? capture : undefined);
    return () => notify(undefined);
  }, [identity, layout, aborted, sessionError, props.onReady]);
  return (
    <View style={styles.root}>
      {!sessionError && !aborted ? (
        <View
          ref={surface}
          collapsable={false}
          style={styles.root}
          onLayout={({ nativeEvent }) => {
            const { width, height } = nativeEvent.layout;
            setLayout((previous) =>
              previous.width === width && previous.height === height ? previous : { width, height },
            );
          }}
        >
          {props.children}
        </View>
      ) : null}
      {sessionError || error || aborted ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {sessionError || error || t('native.authorCapture.cancelled', 'The capture was cancelled.')}
        </Text>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  root: { alignSelf: 'stretch' },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    padding: theme.spacing(3),
  },
}));
