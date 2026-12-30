// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  VideoRenderStrip,
  type VideoRenderStripProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/VideoRenderStrip';
import { authorSourceActionSlot } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/authorSourceAction';
import {
  MAX_PLAYABLE_BYTES,
  renderJobFailure,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/videoFailure';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RESULT = {
  path: 'artifact:videos/demo/out.mp4',
  jobId: 'out',
  fps: 30,
  seconds: 4.4,
  bytes: 2_000_000,
  audioLoweredDb: 1.5,
};

describe('VideoRenderStrip', () => {
  let container: HTMLDivElement | undefined;
  afterEach(() => container?.remove());

  async function show(props: VideoRenderStripProps) {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<VideoRenderStrip {...props} />));
    return container;
  }
  const button = (label: string) =>
    [...(container?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label || b.ariaLabel === label);

  it('renders nothing for no render', async () => {
    expect((await show({ state: { status: 'none' } })).innerHTML).toBe('');
  });

  it('offers Check again when the connection drops mid-render', async () => {
    const onCheckAgain = vi.fn();
    const text = (
      await show({ state: { status: 'rendering', elapsedSeconds: 65, connectionLost: true }, onCheckAgain })
    ).textContent;
    expect(text).toContain('1:05');
    expect(text).toContain('The render keeps going on the host.');
    button('Check again')?.click();
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
  });

  it('shows cancelling and a lost status with dismiss', async () => {
    expect((await show({ state: { status: 'cancelling', elapsedSeconds: 1 } })).textContent).toContain('Cancelling...');
    const onDismiss = vi.fn();
    expect((await show({ state: { status: 'statusLost' }, onDismiss })).textContent).toContain(
      'Render status was lost',
    );
    button('Dismiss')?.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('titles an unmapped failure with its fallback and offers Try again', async () => {
    const onRender = vi.fn();
    const text = (await show({ state: { status: 'failed', failure: renderJobFailure(undefined) }, onRender }))
      .textContent;
    expect(text).toContain('Render failed');
    button('Try again')?.click();
    expect(onRender).toHaveBeenCalledTimes(1);
  });

  it('writes a receipt naming where the MP4 landed', async () => {
    const onOpen = vi.fn();
    const state = { status: 'complete', result: RESULT, finishedAt: '2026-12-06T00:00:00Z', stale: false } as const;
    const text = (await show({ state, onOpen })).textContent;
    expect(text).toContain('in 4s.');
    expect(text).toContain('videos/demo/out.mp4');
    expect(text).toContain('Session artifacts');
    expect(text).toContain('Audio lowered 1.5 dB');
    button('Open MP4')?.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('says a stale or too-large render cannot play here and branches >128 MiB copy by scope', async () => {
    const repoBig = {
      ...RESULT,
      path: 'videos/launch/renders/master.mp4',
      bytes: MAX_PLAYABLE_BYTES + 1,
      audioLoweredDb: null,
    };
    const repoState = {
      status: 'complete',
      result: repoBig,
      finishedAt: '2026-12-06T00:00:00Z',
      stale: true,
    } as const;
    const repoText = (await show({ state: repoState, remote: true, onOpen: vi.fn() })).textContent ?? '';
    expect(repoText).toContain('before your latest changes');
    expect(repoText).toContain('Repository');
    expect(repoText).toContain('Over 128 MiB inline preview limit');
    expect(repoText).not.toContain('Artifacts > Videos');
    expect(button('Open MP4')).toBeUndefined();
    expect(button('Copy path')).toBeDefined();

    const artifactBig = {
      ...RESULT,
      path: 'artifact:videos/launch/renders/master.mp4',
      bytes: MAX_PLAYABLE_BYTES + 1,
      audioLoweredDb: null,
    };
    const artifactState = {
      status: 'complete',
      result: artifactBig,
      finishedAt: '2026-12-06T00:00:00Z',
      stale: false,
    } as const;
    const artifactText = (await show({ state: artifactState, onOpen: vi.fn() })).textContent ?? '';
    expect(artifactText).toContain('Artifacts > Videos');
    expect(button('Open MP4')).toBeUndefined();
    expect(button('Copy path')).toBeUndefined();
  });

  it('renders cancelled, cancel_requested, tryAgainDisabled, and mapped failure causes', async () => {
    expect((await show({ state: { status: 'cancelled' }, onDismiss: vi.fn() })).textContent).toContain('cancelled');
    expect(
      (await show({ state: { status: 'cancel_requested' }, onCheckAgain: vi.fn(), onDismiss: vi.fn() })).textContent,
    ).toContain('Cancellation requested');

    for (const cause of [
      'composition_at_root',
      'not_found',
      'not_available',
      'studio_unavailable',
      'lost_connection',
      'render_failed',
    ] as const) {
      const text = (
        await show({
          state: { status: 'failed', failure: { cause, reason: '', actions: ['tryAgain'] } },
          onRender: vi.fn(),
          renderDisabled: true,
        })
      ).textContent;
      expect(text).toBeTruthy();
      expect((button('Try again') as HTMLButtonElement | undefined)?.disabled).toBe(true);
    }
  });
});

describe('authorSourceActionSlot', () => {
  it('accepts only a version 1 action with createTab', () => {
    const action = { version: 1, createTab: () => ({}) };
    expect(authorSourceActionSlot.parse?.(action)).toBe(action);
    expect(authorSourceActionSlot.parse?.({ version: 2, createTab: () => ({}) })).toBeNull();
    expect(authorSourceActionSlot.parse?.(null)).toBeNull();
  });
});
