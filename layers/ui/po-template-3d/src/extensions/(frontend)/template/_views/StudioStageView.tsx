import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes } from 'react';

import { cameraKey, type CameraAction } from '../_domain/pov';
import type { ActorAnchor } from '../_scene/StudioAnchor';
import { startStageFrames } from './stageFrames';
import { createStudioRenderer, roomGeometry, type StudioCamera } from './studioScene';
import type { StudioFloorProps } from './StudioTwoDFloorView';
import { useCampTravel } from './useCampTravel';

export interface StudioStageProps extends StudioFloorProps {
  camera: StudioCamera;
  onCamera: (action: CameraAction | number) => void;
  actors: readonly (string | null)[];
  speaking?: boolean;
  night: boolean;
  paused: boolean;
  recovery: boolean;
  onRecovery: (failed: boolean) => void;
  covered?: boolean;
  scenery?: HTMLImageElement;
  onAnchorChange?: (anchor: ActorAnchor | null) => void;
}

export function GraphicsRecovery({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div className="absolute z-40 inset-x-3 top-20 mx-auto flex w-fit max-w-full items-center gap-2 rounded-2xl border border-po-border/80 bg-po-panel/92 p-3 text-sm text-po-hi shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_10px_28px_rgba(8,10,16,0.34)] backdrop-blur-xl">
      <output>{t('template3d.stage.paused', 'Graphics paused. Your draft is here.')}</output>
      <Button className="min-h-11" onClick={onRetry}>
        {t('template3d.stage.retry', 'Retry')}
      </Button>
    </div>
  );
}

export function StudioStageView(props: StudioStageProps) {
  const t = useT();
  const { recovery, onRecovery } = props;
  const [hint, setHint] = useState(true);
  if (recovery) return <GraphicsRecovery onRetry={() => onRecovery(false)} />;
  return (
    <div className="absolute inset-0 z-0 overflow-hidden">
      <Scene {...props} />
      {hint && !props.selectedId && props.stations.length > 0 && (
        <Button
          className="absolute z-20 bottom-24 left-1/2 min-h-11 -translate-x-1/2 whitespace-nowrap rounded-full border border-po-border/80 bg-po-panel/92 px-4 text-sm text-po-hi shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_8px_24px_rgba(8,10,16,0.3)] backdrop-blur-xl transition-transform hover:scale-[1.02] active:scale-[0.98]"
          aria-label={t('template3d.stage.dismiss', 'Dismiss hint: Tap a crew member to chat')}
          onClick={() => setHint(false)}
        >
          {t('template3d.stage.hint', 'Tap a crew member to chat')} <span aria-hidden="true">×</span>
        </Button>
      )}
    </div>
  );
}

function Scene(props: StudioStageProps) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<ReturnType<typeof createStudioRenderer>>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [visible, setVisible] = useState(!document.hidden);
  const { width, height } = size;
  const { onAnchorChange, scenery, paused, covered, camera, night } = props;
  const failure = useRef(props.onRecovery);
  useLayoutEffect(() => {
    failure.current = props.onRecovery;
  });
  useLayoutEffect(() => {
    const node = canvas.current!;
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = node.getContext('webgl2', { antialias: true });
      renderer.current = gl && createStudioRenderer(gl);
    } catch (error) {
      if (typeof globalThis.reportError === 'function')
        globalThis.reportError(new Error('Outback: WebGL initialization failed.', { cause: error }));
      renderer.current = null;
    }
    if (!renderer.current) {
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
      failure.current(true);
      return;
    }
    const resize = () => setSize({ width: node.clientWidth, height: node.clientHeight });
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    resize();
    let intersecting = true;
    const update = () =>
      setVisible(
        intersecting &&
          !document.hidden &&
          !node.parentElement?.closest('[aria-hidden=true], [inert]') &&
          !document.querySelector('[data-studio-covered=true]'),
      );
    const coverage = new MutationObserver(update);
    coverage.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-studio-covered', 'inert', 'aria-hidden'],
      subtree: true,
    });
    const viewport = new IntersectionObserver(([entry]) => {
      intersecting = !!entry?.isIntersecting;
      update();
    });
    viewport.observe(node);
    document.addEventListener('visibilitychange', update);
    const lost = () => failure.current(true);
    node.addEventListener('webglcontextlost', lost);
    return () => {
      observer.disconnect();
      viewport.disconnect();
      coverage.disconnect();
      document.removeEventListener('visibilitychange', update);
      node.removeEventListener('webglcontextlost', lost);
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, []);
  const focus = props.stations.find((s) => s.id === props.selectedId)?.slot ?? null;
  // Summary updates need not rebuild the geometry or restart the animation clock.
  const cast = JSON.stringify(props.actors);
  const destination = useMemo(
    () => (width && height ? roomGeometry(width, height, camera, focus, JSON.parse(cast), night) : null),
    [width, height, camera, focus, cast, night],
  );
  const geometry = useCampTravel(destination, paused || !visible || !!covered);
  const clock = useRef(1.4);
  useLayoutEffect(() => {
    if (!geometry || !renderer.current || !visible || covered) return;
    const node = canvas.current!;
    const scale = Math.min(window.devicePixelRatio || 1, 1.6);
    if (node.width !== Math.round(width * scale)) node.width = Math.round(width * scale);
    if (node.height !== Math.round(height * scale)) node.height = Math.round(height * scale);
    const scene = geometry;
    const engine = renderer.current;
    return startStageFrames(
      clock,
      paused,
      (seconds) => engine.draw(scene, seconds, !!scenery, !paused && props.speaking),
      () => failure.current(true),
    );
  }, [geometry, width, height, visible, covered, paused, scenery, props.speaking]);
  useLayoutEffect(() => {
    const hit = focus === null ? null : geometry?.hits[focus];
    onAnchorChange?.(
      hit && hit.x >= 0 && hit.x <= width && hit.y >= 0 && hit.y <= height
        ? { x: hit.x, y: hit.y, size: hit.size, width, height }
        : null,
    );
    return () => onAnchorChange?.(null);
  }, [geometry, focus, width, height, onAnchorChange]);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const moved = useRef(false);
  function blocked() {
    return (
      covered || document.querySelector('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],[role=menu]')
    );
  }
  const controls: HTMLAttributes<HTMLElement> = {
    onKeyDown: (event) => {
      const action = cameraKey(event.nativeEvent);
      if (!action || blocked()) return;
      event.preventDefault();
      props.onCamera(action);
    },
    onPointerDown: (event) => {
      if (event.button !== 0 || !event.isPrimary || blocked()) return;
      moved.current = false;
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event) => {
      const start = drag.current;
      if (!start || start.id !== event.pointerId) return;
      const dx = event.clientX - start.x;
      if (!moved.current && Math.hypot(dx, event.clientY - start.y) < 6) return;
      moved.current = true;
      start.x = event.clientX;
      if (width && dx && !blocked()) props.onCamera((dx * Math.PI) / width);
    },
    onLostPointerCapture: (event) => {
      if (drag.current?.id === event.pointerId) drag.current = null;
    },
    onClickCapture: (event) => {
      if (event.detail && moved.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    onWheel: (event) => {
      if (event.deltaY && !event.ctrlKey && !event.metaKey && !blocked())
        props.onCamera(event.deltaY < 0 ? 'in' : 'out');
    },
  };
  return (
    <div className="relative h-full w-full touch-none select-none">
      {scenery && (
        <img src={scenery.src} alt="" draggable={false} className="absolute inset-0 size-full object-cover" />
      )}
      <canvas
        {...controls}
        ref={canvas}
        tabIndex={0}
        aria-label={t(
          'template3d.stage.camera',
          'Camp camera. Left and right arrows rotate, up and down zoom, R resets.',
        )}
        className="relative block size-full cursor-grab active:cursor-grabbing focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-po-green"
      />
      {geometry?.hits.map((hit, slot) => {
        const station = props.stations.find((s) => s.slot === slot);
        if (!station || !hit || hit.x < 0 || hit.x > width || hit.y < 0 || hit.y > height) return null;
        const selected = station.id === props.selectedId;
        const diameter = Math.max(44, hit.size);
        return (
          <button
            {...controls}
            key={station.id}
            type="button"
            data-studio-session={station.id}
            aria-current={selected || undefined}
            aria-label={station.name + ', ' + station.status}
            onClick={() => props.onSelect(station.id)}
            className="group absolute flex items-center justify-center rounded-full focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green"
            style={{
              left: hit.x - diameter / 2,
              top: hit.y - diameter / 2,
              width: diameter,
              height: diameter,
              zIndex: Math.round(hit.depth + 10),
            }}
          >
            {!props.selectedId && (
              <span
                className="absolute flex min-h-11 min-w-11 items-center justify-center"
                style={{ top: hit.labelY - hit.y + diameter / 2 }}
              >
                <span className="max-w-28 truncate rounded-full border border-white/20 bg-black/55 px-3 py-1 text-xs font-medium text-white shadow-md backdrop-blur-md group-hover:border-po-green group-active:scale-95 group-focus-visible:border-po-green">
                  {station.name}
                </span>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
