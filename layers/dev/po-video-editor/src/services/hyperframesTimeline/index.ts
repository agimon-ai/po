import type { VideoShot, VideoTimeline } from '../../types/videoEditor';

const OPEN_TAG = /<[a-z][\w-]*\b([^>]*)>/giu;
const ATTRIBUTE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu;
const MAX_SHOTS = 500;

function attributes(source: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const match of source.matchAll(ATTRIBUTE))
    result.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? '');
  return result;
}

function seconds(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Reads a composition's timed elements without running it. The root is the first
 * `data-composition-id` element; every other element with both `data-start` and
 * `data-duration` is a shot. The source is untrusted text and nothing here executes it.
 */
export function parseTimeline(html: string): VideoTimeline {
  let root: Map<string, string> | undefined;
  const shots: VideoShot[] = [];
  for (const tag of html.matchAll(OPEN_TAG)) {
    const attrs = attributes(tag[1]);
    if (root === undefined && attrs.has('data-composition-id')) {
      root = attrs;
      continue;
    }
    const start = seconds(attrs.get('data-start'));
    const duration = seconds(attrs.get('data-duration'));
    if (start === null || duration === null || shots.length >= MAX_SHOTS) continue;
    shots.push({ id: attrs.get('id') ?? null, label: attrs.get('data-label') ?? null, start, duration });
  }
  shots.sort((a, b) => a.start - b.start);
  const end = shots.reduce((max, shot) => Math.max(max, shot.start + shot.duration), 0);
  const fps = seconds(root?.get('data-fps'));
  return {
    durationSeconds: seconds(root?.get('data-duration')) ?? end,
    fps: fps !== null && fps > 0 ? fps : 30,
    width: seconds(root?.get('data-width')),
    height: seconds(root?.get('data-height')),
    shots,
  };
}
