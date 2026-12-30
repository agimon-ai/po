import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import { File } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Text, useWindowDimensions, View } from 'react-native';
import Pdf from 'react-native-pdf';
import { StyleSheet } from 'react-native-unistyles';

import { readAuthorImage, stageAuthorMedia } from './authorMediaFiles';
import {
  assertAuthorActive,
  authorMediaError,
  authorVideoFrameRate,
  authorVideoFrameTime,
  type AuthorEncodedImage,
  type AuthorMediaSource,
} from './authorMediaValidation';
import { AuthorVideoTransport } from './AuthorVideoTransport';
export { cropAuthorImage, type CropAuthorImageInput } from './authorMediaFiles';
export type { AuthorMediaSource, AuthorEncodedImage, AuthorCropRect } from './authorMediaValidation';

export interface NativeAuthorMediaProps {
  expectedSessionId: string;
  source: AuthorMediaSource;
  signal?: AbortSignal;
  onError?: (message: string) => void;
}
export interface NativeAuthorPdfProps extends NativeAuthorMediaProps {
  /** One-based page. */
  page?: number;
  onPageChange?: (value: { page: number; pageCount: number }) => void;
}
export interface NativeAuthorVideoProps extends NativeAuthorMediaProps {
  seekSeconds?: number;
  onTimeChange?: (seconds: number) => void;
  /** Explicit frame capture, not a continuous decoded-frame stream. */
  onFrame?: (frame: AuthorEncodedImage & { timeSeconds: number }) => void;
}
function useStagedMedia(props: NativeAuthorMediaProps, kind: 'pdf' | 'video') {
  const { expectedSessionId, signal } = props;
  const { sessionId, bytes, mimeType } = props.source;
  // Parent slot renders recreate the source object. Only changed media restages the native file.
  const source = useMemo(() => ({ sessionId, bytes, mimeType }), [sessionId, bytes, mimeType]);
  const identity = useMemo(() => ({}), [expectedSessionId, source, signal]);
  const current = useRef(identity);
  current.current = identity;
  const mounted = useRef(false);
  const [staged, setStaged] = useState<{ identity: object; uri: string }>();
  const [error, setError] = useState('');
  const callbacks = useRef(props);
  callbacks.current = props;
  const active = () => mounted.current && current.current === identity && !signal?.aborted;
  const fail = (reason: unknown) => {
    if (!active()) return;
    const message = authorMediaError(reason);
    setError(message);
    callbacks.current.onError?.(message);
  };
  useEffect(() => {
    mounted.current = true;
    setError('');
    let file: ReturnType<typeof stageAuthorMedia> | undefined;
    const abort = () => {
      setStaged(undefined);
      setError('The media operation was cancelled.');
    };
    try {
      assertAuthorActive(signal);
      if (kind === 'pdf' ? source.mimeType !== 'application/pdf' : !source.mimeType.startsWith('video/'))
        throw new Error(`This preview requires ${kind === 'pdf' ? 'PDF' : 'video'} bytes.`);
      file = stageAuthorMedia(expectedSessionId, source);
      setStaged({ identity, uri: file.uri });
      signal?.addEventListener('abort', abort, { once: true });
    } catch (reason) {
      const message = authorMediaError(reason);
      setError(message);
      callbacks.current.onError?.(message);
    }
    return () => {
      mounted.current = false;
      signal?.removeEventListener('abort', abort);
      file?.dispose();
    };
  }, [identity, expectedSessionId, source, signal, kind]);
  return { uri: staged?.identity === identity ? staged.uri : undefined, error, fail, active };
}
function ErrorText({ message }: { message: string }) {
  return message ? (
    <Text accessibilityRole="alert" style={styles.error}>
      {message}
    </Text>
  ) : null;
}
export function NativeAuthorPdfView(props: NativeAuthorPdfProps) {
  const t = useT();
  const media = useStagedMedia(props, 'pdf');
  const [navigation, setNavigation] = useState({ page: 1, pageCount: 0 });
  const validPage = props.page === undefined || (Number.isSafeInteger(props.page) && props.page > 0);
  useEffect(() => {
    setNavigation({ page: 1, pageCount: 0 });
  }, [media.uri]);
  useEffect(() => {
    if (!validPage) media.fail(new Error('PDF pages must be positive integers.'));
  }, [validPage]);
  const changed = (page: number, pageCount: number) => {
    if (
      !media.active() ||
      !Number.isSafeInteger(page) ||
      !Number.isSafeInteger(pageCount) ||
      page < 1 ||
      page > pageCount
    )
      return;
    setNavigation({ page, pageCount });
    props.onPageChange?.({ page, pageCount });
  };
  const requestedPage = props.page ?? navigation.page;
  const pageError =
    navigation.pageCount > 0 && requestedPage > navigation.pageCount
      ? t('native.authorMedia.pageOutOfRange', 'The requested PDF page is out of range.')
      : '';
  return (
    <View style={styles.root}>
      {media.uri && validPage ? (
        <Pdf
          key={media.uri}
          style={styles.canvas}
          source={{ uri: media.uri, cache: false }}
          page={pageError ? navigation.page : requestedPage}
          trustAllCerts={false}
          enablePaging
          fitPolicy={2}
          minScale={1}
          maxScale={1}
          scrollEnabled={false}
          enableDoubleTapZoom={false}
          enableTextSelection={false}
          onLoadComplete={(count) => changed(Math.min(requestedPage, count), count)}
          onPageChanged={changed}
          onError={media.fail}
          onPressLink={() => {}}
        />
      ) : null}
      <View style={styles.controls}>
        <Button
          variant="ghost"
          style={styles.control}
          disabled={!navigation.pageCount || navigation.page <= 1}
          onPress={() => {
            changed(navigation.page - 1, navigation.pageCount);
          }}
        >
          {t('native.authorMedia.previousPage', 'Previous page')}
        </Button>
        <Text style={styles.text}>
          {navigation.pageCount
            ? `${navigation.page} / ${navigation.pageCount}`
            : t('native.authorMedia.loadingPdf', 'Loading PDF')}
        </Text>
        <Button
          variant="ghost"
          style={styles.control}
          disabled={!navigation.pageCount || navigation.page >= navigation.pageCount}
          onPress={() => {
            changed(navigation.page + 1, navigation.pageCount);
          }}
        >
          {t('native.authorMedia.nextPage', 'Next page')}
        </Button>
      </View>
      <Text style={styles.hint}>
        {t('native.authorMedia.marksHint', 'Marks refer to this displayed page viewport, not source coordinates.')}
      </Text>
      <ErrorText message={media.error || pageError} />
    </View>
  );
}
export function NativeAuthorVideoView(props: NativeAuthorVideoProps) {
  const media = useStagedMedia(props, 'video');
  return (
    <View style={styles.videoRoot}>
      {media.uri ? (
        <LocalVideo key={media.uri} {...props} uri={media.uri} active={media.active} fail={media.fail} />
      ) : null}
      <ErrorText message={media.error} />
    </View>
  );
}
function LocalVideo(
  props: NativeAuthorVideoProps & { uri: string; active: () => boolean; fail: (reason: unknown) => void },
) {
  const player = useVideoPlayer({ uri: props.uri }, (value) => {
    value.timeUpdateEventInterval = 0.25;
    value.allowsExternalPlayback = false;
    value.staysActiveInBackground = false;
    value.showNowPlayingNotification = false;
  });
  const [ready, setReady] = useState(player.status === 'readyToPlay');
  const [playing, setPlaying] = useState(player.playing);
  const [working, setWorking] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [size, setSize] = useState(player.videoTrack?.size);
  const { height: windowHeight } = useWindowDimensions();
  const [frameRate, setFrameRate] = useState(() =>
    authorVideoFrameRate(player.videoTrack?.frameRate, player.availableVideoTracks),
  );
  const lifetime = useRef(true);
  const capturing = useRef(false);
  const callbacks = useRef(props);
  callbacks.current = props;
  useEffect(() => {
    lifetime.current = true;
    const status = player.addListener('statusChange', ({ status, error }) => {
      if (!callbacks.current.active()) return;
      setReady(status === 'readyToPlay');
      if (status === 'readyToPlay' && Number.isFinite(player.duration)) setDuration(player.duration);
      if (status === 'error') callbacks.current.fail(new Error(error?.message ?? 'Video playback failed.'));
    });
    const time = player.addListener('timeUpdate', ({ currentTime }) => {
      if (!callbacks.current.active() || !Number.isFinite(currentTime)) return;
      setTime(currentTime);
      callbacks.current.onTimeChange?.(currentTime);
    });
    const playingListener = player.addListener('playingChange', ({ isPlaying }) => {
      if (callbacks.current.active()) setPlaying(isPlaying);
    });
    const track = player.addListener('videoTrackChange', ({ videoTrack }) => {
      if (!callbacks.current.active()) return;
      setFrameRate(authorVideoFrameRate(videoTrack?.frameRate, player.availableVideoTracks));
      setSize(videoTrack?.size);
    });
    const source = player.addListener('sourceLoad', ({ availableVideoTracks, duration }) => {
      if (!callbacks.current.active()) return;
      setFrameRate(authorVideoFrameRate(player.videoTrack?.frameRate, availableVideoTracks));
      setSize(player.videoTrack?.size ?? availableVideoTracks[0]?.size);
      if (Number.isFinite(duration)) setDuration(duration);
    });
    const appState = AppState.addEventListener('change', (state) => {
      if (state !== 'active') player.pause();
    });
    return () => {
      lifetime.current = false;
      status.remove();
      time.remove();
      playingListener.remove();
      track.remove();
      source.remove();
      appState.remove();
    };
  }, [player]);
  useEffect(() => {
    if (props.seekSeconds === undefined) return;
    if (!Number.isFinite(props.seekSeconds) || props.seekSeconds < 0) {
      props.fail(new Error('Video seek time must be a non-negative finite number.'));
      return;
    }
    if (!ready || !props.active()) return;
    if (props.seekSeconds > player.duration) {
      props.fail(new Error('Video seek time exceeds its duration.'));
      return;
    }
    try {
      player.currentTime = props.seekSeconds;
      setTime(props.seekSeconds);
    } catch (reason) {
      props.fail(reason);
    }
  }, [props.seekSeconds, ready, player]);
  const seek = (seconds: number) => {
    if (!props.active() || !ready) return;
    try {
      player.currentTime = Math.min(player.duration, Math.max(0, seconds));
      setTime(player.currentTime);
      callbacks.current.onTimeChange?.(player.currentTime);
    } catch (reason) {
      props.fail(reason);
    }
  };
  const step = (direction: -1 | 1) => {
    if (!props.active() || !ready || capturing.current || frameRate === null) return;
    try {
      player.pause();
      seek(authorVideoFrameTime(player.currentTime, player.duration, frameRate, direction));
    } catch (reason) {
      props.fail(reason);
    }
  };
  const capture = async () => {
    if (!props.active() || !ready || capturing.current || !props.onFrame) return;
    capturing.current = true;
    setWorking(true);
    let thumbnails: Awaited<ReturnType<typeof player.generateThumbnailsAsync>> = [];
    let context: ReturnType<typeof ImageManipulator.manipulate> | undefined;
    let image: Awaited<ReturnType<ReturnType<typeof ImageManipulator.manipulate>['renderAsync']>> | undefined;
    let file: File | undefined;
    try {
      player.pause();
      const timeSeconds = player.currentTime;
      thumbnails = await player.generateThumbnailsAsync(timeSeconds, { maxWidth: 1920, maxHeight: 1920 });
      if (!lifetime.current || !props.active()) return;
      if (!thumbnails[0]) throw new Error('No video frame could be decoded.');
      context = ImageManipulator.manipulate(thumbnails[0]);
      image = await context.renderAsync();
      if (!lifetime.current || !props.active()) return;
      const saved = await image.saveAsync({ format: SaveFormat.PNG });
      file = new File(saved.uri);
      if (!lifetime.current || !props.active()) return;
      const encoded = await readAuthorImage(saved.uri, 'image/png', saved.width, saved.height);
      if (lifetime.current && props.active())
        callbacks.current.onFrame?.({ ...encoded, timeSeconds: thumbnails[0].actualTime ?? timeSeconds });
    } catch (reason) {
      if (lifetime.current) props.fail(reason);
    } finally {
      if (file?.exists) file.delete();
      image?.release();
      context?.release();
      thumbnails.forEach((thumbnail) => thumbnail.release());
      capturing.current = false;
      if (lifetime.current && props.active()) setWorking(false);
    }
  };
  const aspectRatio = size && size.width > 0 && size.height > 0 ? size.width / size.height : 16 / 9;
  return (
    <>
      <VideoView
        style={[styles.video, { aspectRatio, maxHeight: windowHeight * 0.6 }]}
        player={player}
        nativeControls={false}
        contentFit="contain"
        // iOS Live Text would float its own button over a paused frame; marking is Po's job here.
        allowsVideoFrameAnalysis={false}
      />
      <AuthorVideoTransport
        ready={ready}
        playing={playing}
        timeSeconds={time}
        durationSeconds={duration}
        canStepFrames={frameRate !== null}
        capturing={working}
        onTogglePlay={() => {
          if (!props.active()) return;
          try {
            if (playing) player.pause();
            else player.play();
          } catch (reason) {
            props.fail(reason);
          }
        }}
        onSkip={(seconds) => seek(player.currentTime + seconds)}
        onStep={step}
        onSeek={seek}
        onCapture={
          props.onFrame
            ? () => {
                void capture();
              }
            : undefined
        }
      />
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, minHeight: 220, backgroundColor: theme.colors.deep },
  videoRoot: { minHeight: 220, gap: theme.spacing(1) },
  canvas: { flex: 1, minHeight: 160, width: '100%' },
  video: { width: '100%', borderRadius: theme.borderRadius.md, overflow: 'hidden', backgroundColor: theme.colors.deep },
  controls: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(2),
  },
  control: { minHeight: 44, minWidth: 44 },
  text: { color: theme.colors.text, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm },
  hint: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    padding: theme.spacing(2),
  },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    padding: theme.spacing(3),
  },
}));
