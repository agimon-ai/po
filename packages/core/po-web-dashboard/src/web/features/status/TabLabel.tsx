import { useEffect, useRef } from 'react';

/** Only animate the text, never the tab hit area or its close control. */
export function TabLabel({ label, reveal }: { label: string; reveal: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const text = ref.current;
    const viewport = text?.parentElement;
    if (!reveal || !text || !viewport || !text.animate) return;
    const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    let animation: Animation | undefined;
    function update() {
      animation?.cancel();
      if (!text || !viewport || motion?.matches || !viewport.clientWidth) return;
      const distance = text.offsetWidth - viewport.clientWidth;
      if (distance <= 0) return;
      const duration = 800 + distance * 32;
      const start = 'translateX(0)';
      const end = `translateX(-${distance}px)`;
      animation = text.animate(
        [
          { transform: start },
          { transform: start, offset: 400 / duration },
          { transform: end, offset: 1 - 400 / duration },
          { transform: end },
        ],
        { duration, iterations: Infinity, direction: 'alternate' },
      );
    }
    update();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : undefined;
    observer?.observe(viewport);
    observer?.observe(text);
    motion?.addEventListener?.('change', update);
    return () => {
      observer?.disconnect();
      motion?.removeEventListener?.('change', update);
      animation?.cancel();
    };
  }, [label, reveal]);
  return (
    <span className="min-w-0 overflow-hidden">
      <span ref={ref} className="block w-max whitespace-nowrap">
        {label}
      </span>
    </span>
  );
}
