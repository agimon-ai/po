import { defineFill } from '@agimon-ai/po-core/web';
import { useEffect, useRef } from 'react';

import { createNeonScene, type NeonPalette, parseHex } from './_lib/neonScene';

import './customisation.css';

/** The active theme's colours, read from Po's tokens on the page. */
function readPalette(): NeonPalette {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: readonly [number, number, number]) =>
    parseHex(style.getPropertyValue(`--po-${name}`), fallback);
  return {
    dark: style.colorScheme.includes('dark'),
    bg: token('bg', [7, 10, 24]),
    cyan: token('cyan', [34, 211, 238]),
    violet: token('violet', [139, 92, 246]),
    magenta: token('magenta', [236, 72, 153]),
  };
}

/**
 * A futuristic scene painted on a canvas behind the whole cockpit, in the active theme's
 * colours; the host makes the content regions translucent while it is mounted. It follows the
 * window size, pixel density and theme, pauses with the tab, and draws one still frame for anyone
 * who asks for less motion.
 */
function NeonBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const scene = createNeonScene();
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let palette = readPalette();
    let width = 0;
    let height = 0;
    let frame = 0;
    let last = performance.now();
    const drawStill = () => {
      if (still) scene.draw(ctx, width, height, 6, 0, palette);
    };
    const resize = () => {
      const ratio = window.devicePixelRatio || 1;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      drawStill();
    };
    const tick = (now: number) => {
      scene.draw(ctx, width, height, now / 1000, Math.min(0.1, (now - last) / 1000), palette);
      last = now;
      frame = requestAnimationFrame(tick);
    };
    // Switching theme in Appearance rewrites the root's tokens; follow it.
    const themeWatch = new MutationObserver(() => {
      palette = readPalette();
      drawStill();
    });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    const sizeWatch = new ResizeObserver(resize);
    sizeWatch.observe(canvas);
    resize();
    if (!still) frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      sizeWatch.disconnect();
      themeWatch.disconnect();
    };
  }, []);
  return <canvas ref={canvasRef} data-testid="customisation-backdrop" className="absolute inset-0 size-full" />;
}

export default defineFill({ component: NeonBackdrop });
