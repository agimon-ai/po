import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** About one collapsed nested row: scrolling up two rows already stops following. */
const DEFAULT_THRESHOLD_PX = 48;
const INTERACTIVE = 'a,button,input,select,summary,textarea,[role="button"],[tabindex]';

export interface FollowBottomOptions {
  /** Identity of what is shown; a change (or a fresh mount while open) snaps to the bottom. `null` while closed. */
  resetKey: string | null;
  /** Id of the first row; a change while paused is a prepend, kept in place. */
  headId: string | null;
  /** Id of the last row; a change is a new entry, followed or flagged unread. */
  tailId: string | null;
  thresholdPx?: number;
}

export interface FollowBottom {
  /** Callback ref for the scrolling element. */
  bindContainer: (element: HTMLElement | null) => void;
  /** Callback ref for the element holding the rows; each row carries `data-entry-id`. */
  bindContent: (element: HTMLElement | null) => void;
  following: boolean;
  /** A new entry arrived below while the reader was scrolled up. */
  unread: boolean;
  /** Follow again: snap to the bottom and focus the scrolling element. */
  jumpToBottom: () => void;
}

function rowOffset(content: HTMLElement | null, id: string | null): number | null {
  if (content === null || id === null) return null;
  for (const row of content.querySelectorAll<HTMLElement>('[data-entry-id]')) {
    if (row.dataset.entryId === id) return row.offsetTop;
  }
  return null;
}

/**
 * Keeps a live list pinned to its newest row until the reader scrolls up or works inside it, then holds their place
 * and reports `unread` when a new row lands below. Callback refs, so a body that unmounts and remounts re-attaches.
 */
export function useFollowBottom({
  resetKey,
  headId,
  tailId,
  thresholdPx = DEFAULT_THRESHOLD_PX,
}: FollowBottomOptions): FollowBottom {
  const [container, bindContainer] = useState<HTMLElement | null>(null);
  const [content, bindContent] = useState<HTMLElement | null>(null);
  const [following, setFollowingState] = useState(true);
  const [unread, setUnread] = useState(false);
  const followingRef = useRef(true);
  const programmatic = useRef<number | null>(null);
  const last = useRef({ resetKey, headId, tailId, container, headOffset: null as number | null });

  const setFollowing = useCallback((next: boolean) => {
    followingRef.current = next;
    setFollowingState(next);
  }, []);

  const write = useCallback(
    (top: number) => {
      if (container === null) return;
      container.scrollTop = top;
      programmatic.current = container.scrollTop;
    },
    [container],
  );
  const pin = useCallback(() => write(container?.scrollHeight ?? 0), [container, write]);

  useLayoutEffect(() => {
    const previous = last.current;
    last.current = { resetKey, headId, tailId, container, headOffset: rowOffset(content, headId) };
    if (container === null || resetKey === null) return;
    if (resetKey !== previous.resetKey || container !== previous.container) {
      setFollowing(true);
      setUnread(false);
      pin();
      return;
    }
    if (headId !== previous.headId && !followingRef.current && previous.headOffset !== null) {
      const moved = rowOffset(content, previous.headId);
      if (moved !== null) write(container.scrollTop + moved - previous.headOffset);
    }
    if (tailId !== previous.tailId) {
      if (followingRef.current) pin();
      else setUnread(true);
    }
  }, [resetKey, headId, tailId, container, content, pin, write, setFollowing]);

  useEffect(() => {
    if (container === null || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      if (followingRef.current) pin();
    });
    observer.observe(container);
    if (content !== null) observer.observe(content);
    return () => observer.disconnect();
  }, [container, content, pin]);

  useEffect(() => {
    if (container === null) return;
    const onScroll = (): void => {
      const written = programmatic.current;
      programmatic.current = null;
      if (written !== null && Math.abs(container.scrollTop - written) < 1) return;
      if (container.scrollHeight - container.scrollTop - container.clientHeight <= thresholdPx) {
        setFollowing(true);
        setUnread(false);
      } else {
        setFollowing(false);
      }
    };
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0) setFollowing(false);
    };
    const pauseOnInteraction = (target: EventTarget | null): void => {
      const hit = target instanceof Element ? target.closest(INTERACTIVE) : null;
      if (hit !== null && hit !== container && container.contains(hit)) setFollowing(false);
    };
    const onPointerDown = (event: PointerEvent): void => pauseOnInteraction(event.target);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Enter' || event.key === ' ') pauseOnInteraction(event.target);
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('wheel', onWheel, { passive: true });
    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('keydown', onKeyDown);
    return () => {
      container.removeEventListener('scroll', onScroll);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('keydown', onKeyDown);
    };
  }, [container, thresholdPx, setFollowing]);

  const jumpToBottom = useCallback(() => {
    setFollowing(true);
    setUnread(false);
    pin();
    container?.focus({ preventScroll: true });
  }, [container, pin, setFollowing]);

  return { bindContainer, bindContent, following, unread, jumpToBottom };
}
