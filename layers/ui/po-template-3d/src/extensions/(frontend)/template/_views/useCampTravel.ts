import { useLayoutEffect, useRef, useState } from 'react';

import { motionDuration } from '../_domain/pov';
import { travelRoom, type Room } from './studioScene';

export function useCampTravel(target: Room | null, instant: boolean) {
  const [frame, setFrame] = useState(target);
  const current = useRef(target);
  useLayoutEffect(() => {
    const from = current.current;
    function show(next: Room | null) {
      current.current = next;
      setFrame(next);
    }
    if (
      !target ||
      !from ||
      instant ||
      (from.focus === target.focus && from.homeSite === target.homeSite) ||
      from.width !== target.width ||
      from.height !== target.height
    ) {
      show(target);
      return;
    }
    const destination = target;
    const origin = from;
    const start = performance.now();
    const duration = motionDuration('full', false);
    let handle: number;
    function move(now: number) {
      const progress = Math.max(0, (now - start) / duration);
      show(travelRoom(origin, destination, progress));
      if (progress < 1) handle = requestAnimationFrame(move);
    }
    move(start);
    return () => cancelAnimationFrame(handle);
  }, [target, instant]);
  return frame;
}
