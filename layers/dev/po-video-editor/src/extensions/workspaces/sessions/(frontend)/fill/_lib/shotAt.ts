import type { VideoShot, VideoTimeline } from '../../../../../../types/videoEditor';

/** The last shot that has started by `time`, so overlapping shots resolve to the newest one. */
export function shotAt(timeline: VideoTimeline, time: number): VideoShot | undefined {
  let current: VideoShot | undefined;
  for (const shot of timeline.shots) if (shot.start <= time && time < shot.start + shot.duration) current = shot;
  return current;
}

/** Ensures the preview iframe only loads a loopback HyperFrames Studio preview route. */
export function isLoopbackStudioPreviewUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return false;
    const segments = url.pathname.split('/');
    return segments[1] === 'api' && segments[2] === 'projects' && segments.length >= 4;
  } catch {
    return false;
  }
}
