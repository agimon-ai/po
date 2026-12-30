import { useT } from '@agimon-ai/po-core/web';
import { Button, type MediaPlaybackState } from '@agimon-ai/po-web-components';
import { useState } from 'react';

export function videoTimeLabel(seconds: number): string {
  const milliseconds = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 1000));
  return `${String(Math.floor(milliseconds / 60000)).padStart(2, '0')}:${String(Math.floor(milliseconds / 1000) % 60).padStart(2, '0')}.${String(milliseconds % 1000).padStart(3, '0')}`;
}

export function AuthorVideoControls({
  playback,
  ready,
  locked,
  marking,
  onSeek,
  onToggle,
  onAnnotate,
}: {
  playback: MediaPlaybackState;
  ready: boolean;
  locked: boolean;
  marking: boolean;
  onSeek: (seconds: number) => void;
  onToggle: () => void;
  onAnnotate: () => void;
}) {
  const t = useT();
  const [seconds, setSeconds] = useState('');
  const duration = playback.duration;
  const invalid =
    seconds.trim() === '' || !Number.isFinite(Number(seconds)) || Number(seconds) < 0 || Number(seconds) > duration;
  const buttonClass = 'min-h-11 px-3 text-base [@media(pointer:fine)]:min-h-8 sm:text-sm';
  return (
    <section
      aria-label={t('author.ui.videoAnnotationControls', 'Video annotation controls')}
      className="mt-2 space-y-2 rounded border border-po-border bg-po-panel p-2.5 text-base text-po-text sm:text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <output
          aria-label={t('author.ui.playbackPosition', 'Playback position')}
          className="font-mono text-base tabular-nums"
        >
          {videoTimeLabel(playback.currentTime)} / {videoTimeLabel(duration)}
        </output>
        <span className="text-po-dim">
          {locked
            ? t(
                'author.ui.annotationDraftAddOrDiscardItBeforeSeeking',
                'Annotation draft: add or discard it before seeking.',
              )
            : marking
              ? t('author.ui.framePausedDragARegionOnTheVideo', 'Frame paused. Drag a region on the video.')
              : t(
                  'author.ui.seekToAMomentThenChooseAnnotateThisFrame',
                  'Seek to a moment, then choose Annotate this frame.',
                )}
        </span>
      </div>
      <input
        aria-label={t('author.ui.videoTimeline', 'Video timeline')}
        type="range"
        min={0}
        max={duration || 0}
        step={0.001}
        value={Math.min(playback.currentTime, duration)}
        disabled={locked || duration <= 0}
        onChange={(event) => onSeek(Number(event.target.value))}
        className="h-11 w-full cursor-pointer accent-po-blue [@media(pointer:fine)]:h-6"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button className={buttonClass} disabled={locked || duration <= 0} onClick={onToggle}>
          {playback.playing ? t('author.ui.pause', 'Pause') : t('author.ui.play', 'Play')}
        </Button>
        <Button
          className={buttonClass}
          disabled={locked || duration <= 0}
          onClick={() => onSeek(Math.max(0, playback.currentTime - 0.1))}
          aria-label={t('author.ui.seekBack01Seconds', 'Seek back 0.1 seconds')}
        >
          {t('author.ui.backTenthSecond', '−0.1s')}
        </Button>
        <Button
          className={buttonClass}
          disabled={locked || duration <= 0}
          onClick={() => onSeek(Math.min(duration, playback.currentTime + 0.1))}
          aria-label={t('author.ui.seekForward01Seconds', 'Seek forward 0.1 seconds')}
        >
          {t('author.ui.forwardTenthSecond', '+0.1s')}
        </Button>
        <Button variant="primary" className={buttonClass} disabled={locked || !ready} onClick={onAnnotate}>
          {t('author.ui.annotateThisFrame', 'Annotate this frame')}
        </Button>
        <form
          className="flex flex-wrap items-center gap-2 sm:ml-auto"
          onSubmit={(event) => {
            event.preventDefault();
            if (!invalid && !locked) onSeek(Number(seconds));
          }}
        >
          <label htmlFor="author-video-seconds" className="text-po-dim">
            {t('author.ui.goToSeconds', 'Go to seconds')}
          </label>
          <input
            id="author-video-seconds"
            type="number"
            min={0}
            max={duration}
            step={0.001}
            value={seconds}
            onChange={(event) => setSeconds(event.target.value)}
            disabled={locked || duration <= 0}
            placeholder="1.250"
            className="h-11 w-24 rounded border border-po-border bg-po-deep px-2 text-lg [@media(pointer:fine)]:h-8 sm:text-sm"
          />
          <Button type="submit" className={buttonClass} disabled={locked || duration <= 0 || invalid}>
            {t('author.ui.go', 'Go')}
          </Button>
        </form>
      </div>
    </section>
  );
}
