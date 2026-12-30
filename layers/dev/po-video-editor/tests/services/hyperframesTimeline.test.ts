import { describe, expect, it } from 'vitest';

import {
  isLoopbackStudioPreviewUrl,
  shotAt,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/shotAt';
import { parseTimeline } from '../../src/services/hyperframesTimeline';

describe('hyperframesTimeline', () => {
  it('parses root metadata and sorts timed shots', () => {
    const html = `
      <div data-composition-id="launch" data-duration="8.5" data-fps="24" data-width="1080" data-height="1920">
        <section id="cta" data-start="5" data-duration="3.5" data-label="Call to action"></section>
        <section id="hook" data-start="0" data-duration="2.5" data-label="Hook"></section>
        <section id="proof" data-start="2" data-duration="3"></section>
      </div>
    `;
    const timeline = parseTimeline(html);
    expect(timeline).toEqual({
      durationSeconds: 8.5,
      fps: 24,
      width: 1080,
      height: 1920,
      shots: [
        { id: 'hook', label: 'Hook', start: 0, duration: 2.5 },
        { id: 'proof', label: null, start: 2, duration: 3 },
        { id: 'cta', label: 'Call to action', start: 5, duration: 3.5 },
      ],
    });
    expect(shotAt(timeline, 1)?.id).toBe('hook');
    // Overlapping window resolves to the newest started shot.
    expect(shotAt(timeline, 2.2)?.id).toBe('proof');
    expect(shotAt(timeline, 9)?.id).toBeUndefined();
  });

  it('falls back to default fps and shot end duration when root attributes are missing', () => {
    const timeline = parseTimeline('<div data-start="1" data-duration="2"></div>');
    expect(timeline.fps).toBe(30);
    expect(timeline.durationSeconds).toBe(3);
    expect(timeline.width).toBeNull();
    expect(timeline.height).toBeNull();
  });

  it('accepts only loopback Studio preview URLs', () => {
    expect(isLoopbackStudioPreviewUrl('http://127.0.0.1:4312/api/projects/p1/preview/comp/a.hyperframes.html')).toBe(
      true,
    );
    expect(isLoopbackStudioPreviewUrl('http://localhost:4312/api/projects/p1/preview/comp/a.hyperframes.html')).toBe(
      true,
    );
    expect(isLoopbackStudioPreviewUrl('https://127.0.0.1:4312/api/projects/p1/preview/comp/a.hyperframes.html')).toBe(
      false,
    );
    expect(isLoopbackStudioPreviewUrl('http://192.168.1.5:4312/api/projects/p1/preview/comp/a.hyperframes.html')).toBe(
      false,
    );
    expect(isLoopbackStudioPreviewUrl('http://127.0.0.1:4312/other')).toBe(false);
    expect(isLoopbackStudioPreviewUrl('not a url')).toBe(false);
  });
});
