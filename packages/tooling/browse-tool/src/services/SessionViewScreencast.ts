import type { Page } from 'playwright';

import { LiveFrameSource, type LiveFrameSnapshot, type LiveFrameSourceOptions } from './LiveFrameSource.js';

/** One cached JPEG and its number. The number changes only when the bytes do, and is never reused. */
export type SessionViewFrame = LiveFrameSnapshot;

export interface SessionViewScreencastOptions extends LiveFrameSourceOptions {
  /** JPEG quality for screencast frames, matching the screenshot path. */
  quality: number;
  /** Stop a page's screencast after this long without a fetch. */
  idleMs?: number;
  /** Past this age the cached frame is replaced by a fresh screenshot. */
  staleMs?: number;
  now?: () => number;
}

/**
 * Live frames for the session view, backed by `LiveFrameSource`.
 *
 * A page's CDP screencast starts on the first fetch, every frame is
 * acknowledged at once so Chrome keeps sending, and only the latest is kept.
 * Viewers pull at their own pace, so a slow viewer drops frames instead of
 * queueing them anywhere.
 */
export class SessionViewScreencast {
  private readonly source: LiveFrameSource;

  constructor(options: SessionViewScreencastOptions) {
    this.source = new LiveFrameSource(options);
  }

  /** The latest frame of a page; `screenshot` runs when no fresh screencast frame exists. */
  frame(pageId: string, page: Page, screenshot: () => Promise<Uint8Array>): Promise<SessionViewFrame> {
    return this.source.frame(pageId, page, screenshot);
  }

  subscribe(pageId: string, page: Page) {
    return this.source.subscribe(pageId, page);
  }

  generation(pageId: string): number | undefined {
    return this.source.getGeneration(pageId);
  }

  invalidate(pageId: string): void {
    this.source.invalidate(pageId);
  }

  dispose(): void {
    this.source.dispose();
  }

  /** Ages out the cached frame so the next fetch screenshots, used right after the person acts on the page. */
  expire(pageId: string): void {
    this.source.expire(pageId);
  }
}
