import { type ComponentProps, useEffect, useRef, useState } from 'react';

import { clockRefreshMs, clockText } from '../lib/runDuration';

export interface LiveDurationProps extends Omit<ComponentProps<'span'>, 'children'> {
  /** The copy before the elapsed time, such as "running". */
  label: string;
  /** Epoch milliseconds the clock counts from. */
  since: number;
}

/**
 * "running · 12m" that ages by itself. Each minute it rewrites its own text node
 * rather than re-rendering, so a list of running sessions needs no shared clock.
 */
export function LiveDuration({ label, since, ...props }: LiveDurationProps) {
  const ref = useRef<HTMLSpanElement>(null);
  // The first paint's time; the effect below keeps the text current from then on.
  const [mountedAt] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = (): void => {
      const now = Date.now();
      // React owns this text node and keeps it; writing its value is what React would do on a render.
      const node = ref.current?.firstChild;
      if (node) node.nodeValue = clockText({ label, since }, now);
      timer = setTimeout(tick, clockRefreshMs(since, now));
    };
    tick();
    return () => clearTimeout(timer);
  }, [label, since]);
  return (
    <span ref={ref} data-slot="live-duration" {...props}>
      {clockText({ label, since }, mountedAt)}
    </span>
  );
}
