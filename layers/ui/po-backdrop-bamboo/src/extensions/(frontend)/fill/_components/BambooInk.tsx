import { useEffect, useRef, useState } from 'react';

import { INK, inkLayout } from '../_lib/inkArt';

const LAYOUT = inkLayout();

/** Where the night's fireflies hover around the sleeping Po, as shares of the right layer. */
const FIREFLIES = [
  { left: '60%', top: '64%' },
  { left: '73%', top: '58%' },
  { left: '86%', top: '70%' },
  { left: '55%', top: '80%' },
] as const;

/**
 * Po in the bamboo, painted in ink on silk. The silk is the theme's `deep` surface with a neutral grain, and
 * the painting's three corner layers sit on it, so the backdrop keeps the theme's colour in light and dark
 * alike; a dark scheme shows the night painting. At night a few fireflies drift, unless the person asks for
 * less motion or a story holds it `still`.
 */
export function BambooInk({ still = false }: { still?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [dark, setDark] = useState(false);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    // Read from inherited style, so a story's themed wrapper works like the page root.
    const read = () => setDark(getComputedStyle(root).colorScheme.includes('dark'));
    read();
    // Switching theme in Appearance rewrites the root's attributes; follow it.
    const watch = new MutationObserver(read);
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
    return () => watch.disconnect();
  }, []);

  useEffect(() => {
    const root = ref.current;
    if (!root || still || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const runs = Array.from(root.querySelectorAll<HTMLElement>('[data-firefly]'), (firefly, index) =>
      firefly.animate(
        [
          { opacity: 0.1, transform: 'translate(0, 0)' },
          { opacity: 0.9, transform: `translate(${index % 2 ? -6 : 6}px, -8px)` },
          { opacity: 0.1, transform: 'translate(0, 0)' },
        ],
        { duration: 5200 + index * 1700, delay: -index * 1300, iterations: Infinity, easing: 'ease-in-out' },
      ),
    );
    return () => runs.forEach((run) => run.cancel());
  }, [dark, still]);

  const art = dark ? INK.night : INK.day;
  return (
    <div
      ref={ref}
      aria-hidden
      data-testid="bamboo-backdrop"
      className="pointer-events-none absolute inset-0 overflow-hidden bg-po-deep select-none [container-type:size]"
    >
      <img
        src={art.grain}
        alt=""
        draggable={false}
        className="absolute inset-0 size-full object-cover opacity-50 mix-blend-overlay"
      />
      <img
        src={art.topLeft}
        alt=""
        draggable={false}
        style={LAYOUT.topLeft}
        className="absolute top-0 left-0 w-auto object-contain object-left-top"
      />
      <img
        src={art.bottomLeft}
        alt=""
        draggable={false}
        style={LAYOUT.bottomLeft}
        className="absolute bottom-0 left-0 w-auto object-contain object-left-bottom"
      />
      <div style={LAYOUT.right} className="absolute right-0 bottom-0 h-full">
        <img src={art.right} alt="" draggable={false} className="size-full" />
        {dark
          ? FIREFLIES.map((place) => (
              <span
                key={place.left}
                data-firefly
                style={place}
                className="absolute size-1 rounded-full bg-po-yellow opacity-60 shadow-[0_0_6px_2px_var(--po-yellow)]"
              />
            ))
          : null}
      </div>
    </div>
  );
}
