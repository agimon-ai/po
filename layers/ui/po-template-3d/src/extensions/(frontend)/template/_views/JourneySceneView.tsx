import { useT } from '@agimon-ai/po-core/web';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ChevronDownIcon,
  MessageIcon,
  VolumeIcon,
  WrenchIcon,
} from '@agimon-ai/po-web-components';
import { crewPortrait, sessionStoreFor } from '@agimon-ai/po-web-dashboard';
import { shallow, useSelector } from '@tanstack/react-store';
import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

import { cameraKey, initialCamera, moveCamera, zoomRange, type CameraAction } from '../_domain/pov';
import { campProximity } from '../_scene/campAudio';
import type { ActorAnchor } from '../_scene/StudioAnchor';
import { CampSignals } from './CampSignals';
import { createJourneyRenderer, type CampFxInput } from './JourneySceneRenderer';
import { frame, glide, seat, type SceneLayout, type SceneSession } from './JourneySceneTravel';
import { startStageFrames } from './stageFrames';
import type { Room } from './studioScene';

const campStyles = `
        .journey-compass { display:grid; grid-template: repeat(3, 26px) / repeat(3, 26px); place-items:center; overflow:hidden; touch-action:none; padding: 3px; border-radius: 999px; opacity: 0.74; transition: opacity 180ms ease, border-color 180ms ease, transform 180ms ease; }
        .journey-compass:hover, .journey-compass:focus-within { opacity: 1; transform: scale(1.03); }
        .journey-compass button { display:grid; place-items:center; border-radius:50%; padding:0; min-height:24px!important; min-width:24px!important; width:24px; height:24px; color: inherit; opacity: 0.8; transition: background 140ms ease, opacity 140ms ease; }
        .journey-compass button:hover { opacity: 1; }
        .journey-compass button:focus-visible { outline-offset:-3px; }
        .journey-actor { touch-action:none; }
        .journey-actor:hover, .journey-actor[data-hovered] { z-index: 32!important; }
        .journey-actor:hover .journey-nameplate, .journey-actor[data-hovered] .journey-nameplate { transform: translateX(-50%) translateY(-2px)!important; border-color: rgba(236, 239, 244, 0.42)!important; box-shadow: inset 0 1px 0 rgba(255,255,255,0.16), 0 8px 22px rgba(8, 10, 16, 0.42)!important; }
        [data-camp-tone="light"] .journey-actor:hover .journey-nameplate, [data-camp-tone="light"] .journey-actor[data-hovered] .journey-nameplate { border-color: rgba(69, 93, 45, 0.52)!important; box-shadow: inset 0 1px 0 rgba(255,255,255,0.88), 0 6px 18px rgba(36, 30, 25, 0.18)!important; }
        .journey-nameplate { transition: transform 150ms cubic-bezier(.2,.8,.2,1), border-color 150ms ease, background 150ms ease, box-shadow 150ms ease; letter-spacing: -0.01em; }
        .journey-actor [data-pet-cue="working"] { border-radius: 10px; margin-bottom: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; letter-spacing: -0.015em; }
        .journey-actor [data-pet-cue="working"]:not([data-cue-below])::after {
          content: ''; position: absolute; top: 100%; left: 50%;
          width: 7px; height: 7px; box-sizing: border-box;
          transform: translate(-50%, -50%) rotate(45deg);
          clip-path: polygon(0 100%, 100% 0, 100% 100%);
          background: rgba(31, 36, 45, 0.94); border-right: 1px solid rgba(236, 239, 244, 0.16); border-bottom: 1px solid rgba(236, 239, 244, 0.16);
        }
        [data-camp-tone="light"] .journey-actor [data-pet-cue="working"]::after {
          background: rgba(250, 244, 236, 0.96); border-right-color: rgba(152, 134, 118, 0.4); border-bottom-color: rgba(152, 134, 118, 0.4);
        }
        .journey-actor [data-pet-attention] {
          background: rgba(43, 49, 61, 0.95);
          border-color: rgba(234, 168, 145, 0.56);
          color: #eceff4;
          box-shadow: inset 0 1px 0 rgba(255,255,255,0.1), 0 6px 22px rgba(10, 12, 18, 0.38), 0 0 0 3px rgba(234, 168, 145, 0.12);
        }
        [data-camp-tone="light"] .journey-actor [data-pet-attention] {
          background: rgba(250, 244, 236, 0.97);
          border-color: rgba(148, 67, 45, 0.48);
          color: #241e19;
          box-shadow: inset 0 1px 0 rgba(255,255,255,0.85), 0 6px 18px rgba(36, 30, 25, 0.16), 0 0 0 3px rgba(148, 67, 45, 0.1);
        }
        .journey-sleep { color: rgba(236, 239, 244, 0.86); text-shadow: 0 1px 4px rgba(15, 18, 24, 0.72); }
        [data-camp-tone="light"] .journey-sleep { color: rgba(36, 30, 25, 0.78); text-shadow: 0 1px 4px rgba(250, 244, 236, 0.8); }
        .journey-sleep > span { display: inline-block; line-height: 1; }
        @keyframes journey-snooze {
          0% { opacity: 0; transform: translate(-5px, 5px) scale(.65); }
          18%, 65% { opacity: 1; }
          100% { opacity: 0; transform: translate(6px, -13px) scale(1.18); }
        }
        @keyframes journey-pulse {
          0%, 100% { opacity: 1; transform: scale(1); }
          50% { opacity: 0.48; transform: scale(0.84); }
        }
        @keyframes journey-attention-breathe {
          0%, 100% { box-shadow: inset 0 1px 0 rgba(255,255,255,0.12), 0 6px 20px rgba(10, 12, 18, 0.36), 0 0 0 2px rgba(234, 168, 145, 0.14); }
          50% { box-shadow: inset 0 1px 0 rgba(255,255,255,0.12), 0 6px 20px rgba(10, 12, 18, 0.36), 0 0 0 5px rgba(234, 168, 145, 0.24); }
        }
        @media (prefers-reduced-motion: no-preference) {
          .journey-sleep[data-drifting] > span { animation: journey-snooze 2.8s ease-in-out infinite; }
          .journey-live-dot { animation: journey-pulse 1.9s ease-in-out infinite; }
          .journey-actor [data-pet-attention] { animation: journey-attention-breathe 2.6s ease-in-out infinite; }
        }
        .journey-crowded { opacity: 0.92; }
        .journey-actor:focus-visible{outline:2px solid #a6c084;outline-offset:2px;border-radius:24px;z-index:35!important}
        .journey-glass{color:#eceff4;background:rgba(31, 36, 45, 0.88);backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);border:1px solid rgba(236, 239, 244, 0.14);border-radius:999px;box-shadow:inset 0 1px 0 rgba(255, 255, 255, 0.09), 0 8px 24px rgba(8, 10, 16, 0.34)}
        [data-camp-tone="light"] .journey-glass{color:#241e19;background:rgba(250, 244, 236, 0.92);border:1px solid rgba(152, 134, 118, 0.38);box-shadow:inset 0 1px 0 rgba(255, 255, 255, 0.8), 0 6px 20px rgba(36, 30, 25, 0.13)}
        .journey-glass button,button.journey-glass{cursor:pointer;min-height:34px;min-width:34px;transition:background 140ms ease,color 140ms ease,border-color 140ms ease,transform 120ms ease}
        .journey-glass button:disabled{opacity:.38;cursor:default}
        .journey-capsule{display:flex;align-items:center;overflow:hidden;padding:3px;gap:2px}
        .journey-capsule button{border-radius:999px;min-height:30px;min-width:30px}
        .journey-capsule button:focus-visible{outline-offset:-2px}
        .journey-glass button:hover:not(:disabled),button.journey-glass:hover:not(:disabled){background:rgba(236, 239, 244, 0.1)}
        .journey-glass button:active:not(:disabled),button.journey-glass:active:not(:disabled){background:rgba(236, 239, 244, 0.16);transform:scale(0.95)}
        [data-camp-tone="light"] .journey-glass button:hover:not(:disabled),[data-camp-tone="light"] button.journey-glass:hover:not(:disabled){background:rgba(36, 30, 25, 0.07)}
        [data-camp-tone="light"] .journey-glass button:active:not(:disabled),[data-camp-tone="light"] button.journey-glass:active:not(:disabled){background:rgba(36, 30, 25, 0.13);transform:scale(0.95)}
        .journey-glass button:focus-visible,button.journey-glass:focus-visible{outline:2px solid #a6c084;z-index:30!important}
        fieldset.journey-glass{margin:0}
`;

function WorkingCue({
  id,
  fallback,
  lines,
  lightTone,
}: {
  id: string;
  fallback: string;
  lines: number;
  lightTone: boolean;
}) {
  const { tool, message } = useSelector(
    sessionStoreFor(id),
    (state) => {
      const entry = state.streaming ? state.entries.at(-1) : undefined;
      const tool = entry?.kind === 'tool' && entry.running ? entry.name : undefined;
      const message =
        lines && entry?.kind === 'assistant' && entry.streaming ? entry.text.trim().slice(0, lines * 80) : '';
      return { tool, message };
    },
    { compare: shallow },
  );
  const text = tool || message || fallback;
  const indicator = tool ? (
    <WrenchIcon size={12} style={{ flexShrink: 0, color: lightTone ? '#455d2d' : '#a6c084' }} />
  ) : message ? (
    <MessageIcon size={12} style={{ flexShrink: 0, opacity: 0.8 }} />
  ) : (
    <span
      className="journey-live-dot"
      style={{
        width: 6,
        height: 6,
        borderRadius: '50%',
        flexShrink: 0,
        background: lightTone ? '#455d2d' : '#a6c084',
      }}
    />
  );
  if (!lines) return indicator;
  return (
    <>
      {indicator}
      <span
        style={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          minWidth: 0,
          ...(lines > 1
            ? ({
                display: '-webkit-box',
                WebkitBoxOrient: 'vertical',
                WebkitLineClamp: lines,
                whiteSpace: 'normal',
                overflowWrap: 'anywhere',
                textAlign: 'left',
                lineHeight: 1.35,
              } as const)
            : {}),
        }}
      >
        {text}
        {!text.endsWith('…') && '…'}
      </span>
    </>
  );
}

function useGlide(destination: Room, covered: boolean, reduced: boolean) {
  const [pose, setPose] = useState(() => glide(destination, destination, 280));
  const displayed = useRef(pose);
  useLayoutEffect(() => {
    displayed.current = pose;
  }, [pose]);
  useLayoutEffect(() => {
    if (covered && displayed.current.width === destination.width && displayed.current.height === destination.height)
      return;
    const from = displayed.current;
    if (reduced || from.width !== destination.width || from.height !== destination.height) {
      setPose(glide(from, destination, 280));
      return;
    }
    let previous: number | undefined;
    let elapsed = 0;
    let request: number;
    function tick(now: number) {
      // A slow session mount must not consume the entire glide before it paints.
      elapsed += Math.min(70, now - (previous ?? now));
      previous = now;
      setPose(glide(from, destination, elapsed));
      if (elapsed < 280) request = requestAnimationFrame(tick);
    }
    request = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(request);
  }, [destination, covered, reduced]);
  // A roster change takes effect even before the first movement frame.
  return glide(pose, destination, 0);
}

// Projected hit targets belong to the DOM, not the WebGL draw inputs.
function sameFrame(a: Room, b: Room) {
  const { hits: _a, crew, fires = [], ...view } = a;
  const { hits: _b, crew: next, fires: sites = [], ...camera } = b;
  return (
    shallow(view, camera) &&
    crew.length === next.length &&
    fires.length === sites.length &&
    crew.every((actor, i) => shallow(actor, next[i])) &&
    fires.every((fire, i) => shallow(fire, sites[i]))
  );
}

export type LightMode = 'auto' | 'morning' | 'golden' | 'night';

function resolveTimeOfDay(mode: LightMode, night: boolean) {
  if (mode === 'morning') return 0.05;
  if (mode === 'golden') return 0.48;
  if (mode === 'night') return 0.92;
  return night ? 0.88 : 0.05;
}

interface LiveCampFx {
  cursor: { x: number; z: number } | null;
  hoveredId: string | null;
  hoveredCampSite: string | null;
  stokeStartedAt: number;
  stokeSite: string | null;
  reacts: Map<string, number>;
  handoffs: {
    id: string;
    fromId: string;
    toId: string;
    startedAt: number;
    duration: number;
    tone?: 'gold' | 'jade' | 'ember';
    landed?: boolean;
  }[];
  bursts: { id?: string; x?: number; y?: number; z?: number; startedAt: number; tone?: 'gold' | 'jade' | 'ember' }[];
}

function sampleLiveFx(live: LiveCampFx, nowSec: number): CampFxInput {
  const stokeAge = nowSec - live.stokeStartedAt;
  const stoke = stokeAge >= 0 && stokeAge < 2.8 ? Math.exp(-stokeAge * 1.2) * 1.35 : 0;
  const reacts = new Map<string, number>();
  for (const [id, startedAt] of live.reacts) {
    const age = nowSec - startedAt;
    if (age >= 0 && age < 1.45) reacts.set(id, age);
    else if (age >= 1.45) live.reacts.delete(id);
  }
  const handoffs: { fromId: string; toId: string; progress: number; tone?: 'gold' | 'jade' | 'ember' }[] = [];
  for (let i = live.handoffs.length - 1; i >= 0; i--) {
    const h = live.handoffs[i];
    if (nowSec < h.startedAt) continue;
    const progress = (nowSec - h.startedAt) / h.duration;
    if (progress >= 1) {
      live.handoffs.splice(i, 1);
      continue;
    }
    if (progress >= 0.78 && !h.landed) {
      h.landed = true;
      live.reacts.set(h.toId, nowSec);
      live.bursts.push({ id: h.toId, startedAt: nowSec, tone: h.tone === 'ember' ? 'gold' : 'jade' });
    }
    handoffs.push({ fromId: h.fromId, toId: h.toId, progress: Math.max(0, progress), tone: h.tone });
  }
  const bursts: {
    id?: string;
    x?: number;
    y?: number;
    z?: number;
    age: number;
    tone?: 'gold' | 'jade' | 'ember';
  }[] = [];
  for (let i = live.bursts.length - 1; i >= 0; i--) {
    const b = live.bursts[i];
    const age = nowSec - b.startedAt;
    if (age >= 1.45) {
      live.bursts.splice(i, 1);
      continue;
    }
    if (age >= 0) bursts.push({ id: b.id, x: b.x, y: b.y, z: b.z, age, tone: b.tone });
  }
  return {
    cursor: live.cursor,
    hoveredId: live.hoveredId,
    hoveredCampSite: live.hoveredCampSite,
    stoke,
    stokeSite: stoke > 0 ? live.stokeSite : null,
    reacts,
    handoffs,
    bursts,
  };
}

function CampCanvas({
  room,
  paused,
  speaking,
  retry,
  createRenderer,
  customScenery,
  lightMode,
  liveRef,
  fail,
  recover,
}: {
  room: Room;
  paused: boolean;
  speaking: boolean;
  retry: number;
  createRenderer: typeof createJourneyRenderer;
  customScenery: boolean;
  lightMode: LightMode;
  liveRef: React.RefObject<LiveCampFx>;
  fail: () => void;
  recover: () => void;
}) {
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<ReturnType<typeof createJourneyRenderer> | null>(null);
  const previousRef = useRef<{
    room: Room;
    speaking: boolean;
    customScenery: boolean;
    lightMode: LightMode;
    ratio: number;
  } | null>(null);
  const clock = useRef(1.4);
  const modeRef = useRef(lightMode);
  const smoothTodRef = useRef<number | null>(null);
  const lastFrameSecRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    modeRef.current = lightMode;
  }, [lightMode]);
  useLayoutEffect(() => {
    const node = canvas.current!;
    function lost(e: Event) {
      e.preventDefault();
      fail();
    }
    function restored() {
      recover();
    }
    node.addEventListener('webglcontextlost', lost);
    node.addEventListener('webglcontextrestored', restored);
    try {
      const gl = node.getContext('webgl2', { antialias: true });
      if (gl) renderer.current = createRenderer(gl);
      if (!renderer.current) fail();
    } catch (error) {
      if (typeof globalThis.reportError === 'function')
        globalThis.reportError(new Error('Outback: WebGL initialization failed.', { cause: error }));
      fail();
    }
    return () => {
      node.removeEventListener('webglcontextlost', lost);
      node.removeEventListener('webglcontextrestored', restored);
      previousRef.current = null;
      renderer.current?.dispose();
      renderer.current = null;
    };
  }, [retry, fail, recover, createRenderer]);
  const current = useRef(room);
  const ratio = Math.min(window.devicePixelRatio, 2);
  useLayoutEffect(() => {
    const last = previousRef.current;
    if (
      last &&
      last.speaking === speaking &&
      last.customScenery === customScenery &&
      last.lightMode === lightMode &&
      last.ratio === ratio &&
      sameFrame(last.room, room)
    )
      return;
    previousRef.current = { room, speaking, customScenery, lightMode, ratio };
    current.current = room;
    try {
      const targetTod = resolveTimeOfDay(lightMode, room.night);
      if (paused || smoothTodRef.current === null) smoothTodRef.current = targetTod;
      renderer.current?.draw({ ...room, timeOfDay: smoothTodRef.current }, clock.current, speaking, customScenery);
    } catch (error) {
      if (typeof globalThis.reportError === 'function')
        globalThis.reportError(new Error('Outback: WebGL scene draw failed.', { cause: error }));
      fail();
    }
  }, [room, speaking, fail, customScenery, lightMode, ratio, createRenderer, paused]);
  useLayoutEffect(
    () =>
      startStageFrames(
        clock,
        paused,
        (seconds) => {
          const r = current.current;
          const targetTod = resolveTimeOfDay(modeRef.current, r.night);
          const nowSec = performance.now() / 1000;
          const dt = Math.min(0.1, Math.max(0.001, nowSec - (lastFrameSecRef.current ?? nowSec)));
          lastFrameSecRef.current = nowSec;
          if (smoothTodRef.current === null) smoothTodRef.current = targetTod;
          else smoothTodRef.current += (targetTod - smoothTodRef.current) * (1 - Math.exp(-6.5 * dt));
          const fx = liveRef.current ? sampleLiveFx(liveRef.current, nowSec) : undefined;
          renderer.current?.draw({ ...r, timeOfDay: smoothTodRef.current }, seconds, speaking, customScenery, fx);
        },
        fail,
      ),
    [paused, speaking, fail, retry, customScenery, liveRef],
  );
  return (
    <canvas
      aria-label={t(
        'outback.camera.directions',
        'Camp camera. Arrow keys pan. Shift plus left or right rotates. Plus and minus zoom. Home resets.',
      )}
      tabIndex={0}
      ref={canvas}
      width={Math.round(room.width * ratio)}
      height={Math.round(room.height * ratio)}
      style={{ position: 'relative', width: '100%', height: '100%', touchAction: 'none' }}
    />
  );
}

interface Props extends SceneLayout {
  preferences: { day: boolean; paused: boolean; reduced: boolean };
  covered: boolean;
  blocked: boolean;
  scenery?: HTMLImageElement;
  graphicsLost?: boolean;
  retryGraphics?: () => void;
  createRenderer?: typeof createJourneyRenderer;
  onSettings: () => void;
  select: (id: string) => void;
  onAnchorChange?: (anchor: ActorAnchor | null) => void;
  onRecovery?: (lost: boolean) => void;
  desks?: (string | null)[];
  audio?: { enabled: boolean; unavailable: boolean; toggle: () => void; setProximity?: (near: number) => void };
  liveSignals?: boolean;
  onSelectCamp?: (site: string, sessionId: string) => void;
}
export function JourneySceneView(props: Props) {
  const t = useT();
  const { covered, blocked, selected, sessions, preferences, width, height, compact, chatSize, dockHeight } = props;
  const [camp, setCamp] = useState({ ...initialCamera, panX: 0, panY: 0 });
  const [lightMode, setLightMode] = useState<LightMode>('auto');
  const [prevDay, setPrevDay] = useState(preferences.day);
  if (prevDay !== preferences.day) {
    setPrevDay(preferences.day);
    if (lightMode !== 'auto') setLightMode('auto');
  }
  const [liveSignalPairs, setLiveSignalPairs] = useState<readonly { id: string; from: string; to: string }[]>([]);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredCamp, setHoveredCamp] = useState<string | null>(null);
  const [hoveredFire, setHoveredFire] = useState<{ site: string; x: number; z: number } | null>(null);
  const liveRef = useRef<LiveCampFx>({
    cursor: null,
    hoveredId: null,
    hoveredCampSite: null,
    stokeStartedAt: -99,
    stokeSite: null,
    reacts: new Map(),
    handoffs: [],
    bursts: [],
  });
  const seenHandoffIds = useRef(new Set<string>());
  const triggerReact = useCallback((id: string, tone: 'gold' | 'jade' | 'ember' = 'jade') => {
    const nowSec = performance.now() / 1000;
    liveRef.current.reacts.set(id, nowSec);
    liveRef.current.bursts.push({ id, startedAt: nowSec, tone });
  }, []);
  const stokeCampfire = useCallback((fire?: { site: string; x: number; z: number }) => {
    const nowSec = performance.now() / 1000;
    const fx = fire?.x ?? 0;
    const fz = fire?.z ?? 0;
    liveRef.current.stokeStartedAt = nowSec;
    liveRef.current.stokeSite = fire?.site ?? null;
    liveRef.current.bursts.push({ x: fx, y: 0.25, z: fz, startedAt: nowSec, tone: 'ember' });
  }, []);
  useLayoutEffect(() => {
    liveRef.current.hoveredId = hoveredId;
    liveRef.current.hoveredCampSite = hoveredCamp;
  }, [hoveredId, hoveredCamp]);
  const homeLocation = sessions.find((s) => s.location?.home)?.location;
  const homeId = homeLocation?.site;
  useLayoutEffect(() => {
    const nowSec = performance.now() / 1000;
    for (const sig of liveSignalPairs) {
      if (seenHandoffIds.current.has(sig.id)) continue;
      seenHandoffIds.current.add(sig.id);
      if (seenHandoffIds.current.size > 64) {
        const oldest = seenHandoffIds.current.values().next().value;
        if (oldest !== undefined) seenHandoffIds.current.delete(oldest);
      }
      liveRef.current.handoffs.push({
        id: sig.id,
        fromId: sig.from,
        toId: sig.to,
        startedAt: nowSec,
        duration: 1.85,
      });
      liveRef.current.reacts.set(sig.from, nowSec);
    }
  }, [liveSignalPairs]);
  const lightTone = lightMode === 'morning' || (lightMode === 'auto' && preferences.day);
  const [dragging, setDragging] = useState(false);
  const [chat, setChat] = useState<typeof camp | null>(null);
  if (!selected && chat) setChat(null);
  const [origin, setOrigin] = useState(homeId);
  if (origin !== homeId) {
    setOrigin(homeId);
    setCamp({ ...camp, zoom: camp.zoom < 0.72 ? 1 : camp.zoom, panX: 0, panY: 0 });
    setChat(null);
  }
  const camera = selected ? (chat ?? { ...camp, panX: 0, panY: 0, zoom: 1 }) : camp;
  const viewWidth = width - (selected && !compact ? chatSize : 0);
  const viewHeight = height - dockHeight - (selected && compact ? chatSize : 0);
  const [previous, setPrevious] = useState(() =>
    seat(
      sessions.map((s) => s.id),
      selected?.id,
    ),
  );
  const floor = seat(
    sessions.map((s) => s.id),
    selected?.id,
    props.desks ? { ...previous, desks: props.desks } : previous,
  );
  if (JSON.stringify(previous) !== JSON.stringify(floor)) setPrevious(floor);
  const { room, occupants, normal } = frame(props, floor, camera, liveSignalPairs);
  function move(
    action: CameraAction | number | { dx: number; dy: number; pinch?: { factor: number; x: number; y: number } },
  ) {
    if (blocked || covered) return;
    function update(prev: typeof camp) {
      if (action === 'reset') return { ...initialCamera, panX: 0, panY: 0 };
      if (typeof action === 'object') {
        let { zoom, panX, panY } = prev;
        let scale = room.scale;
        if (action.pinch && action.pinch.factor !== 1) {
          const { factor, x, y } = action.pinch;
          // Match the projection's actual pixel scale, not just camera.zoom:
          // the overview interpolates exponentially and the focus origin moves.
          const { room: before, normal, worldFit } = frame(props, floor, prev);
          const relative = (before.scale * factor) / normal;
          const requested =
            relative >= 1 || worldFit >= normal
              ? relative
              : 1 - ((1 - zoomRange.min) * Math.log(relative)) / Math.log(worldFit / normal);
          zoom = Math.max(zoomRange.min, Math.min(selected && !homeId ? 1.1 : zoomRange.max, requested));
          const after = frame(props, floor, { ...prev, zoom }).room;
          scale = after.scale;
          const ratio = scale / before.scale;
          panX += x - after.ox - (x - before.ox) * ratio;
          panY += y - after.oy - (y - before.oy) * ratio;
        }
        // Truly infinite Outback panning: no artificial world wall (keep only a numeric finite safety guard).
        const maxPan = Math.max(1e6, scale * 1e4);
        const bound = (value: number) => (Number.isFinite(value) ? Math.max(-maxPan, Math.min(maxPan, value)) : 0);
        return {
          ...prev,
          zoom,
          panX: bound(panX + action.dx),
          panY: bound(panY + action.dy),
        };
      }
      const next = moveCamera(prev, action);
      const zoom = selected && !homeId ? Math.min(1.1, next.zoom) : next.zoom;
      if (zoom === prev.zoom) return { ...prev, ...next, zoom };
      const ratio = zoom === zoomRange.min ? 0 : zoom / prev.zoom;
      return { ...prev, ...next, zoom, panX: prev.panX * ratio, panY: prev.panY * ratio };
    }
    if (selected) setChat((prev) => update(prev ?? { ...camp, panX: 0, panY: 0, zoom: 1 }));
    else setCamp(update);
  }
  // Compass and keyboard move the camera, so the projected ground shifts the opposite way.
  const step = -Math.max(32, Math.min(80, Math.min(viewWidth, viewHeight) * 0.14));
  function keyMove(event: KeyboardEvent) {
    const action = cameraKey(event);
    if (!action || covered || blocked) return;
    const arrows: Record<string, { dx: number; dy: number }> = {
      ArrowLeft: { dx: -step, dy: 0 },
      ArrowRight: { dx: step, dy: 0 },
      ArrowUp: { dx: 0, dy: -step },
      ArrowDown: { dx: 0, dy: step },
    };
    event.preventDefault();
    move(event.shiftKey ? action : (arrows[event.key] ?? action));
  }
  useLayoutEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.target === document.body && (event.key.startsWith('Arrow') || event.key === 'Home')) keyMove(event);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  // Hydration, draft and speaking changes must not restart camera travel.
  const key = JSON.stringify([
    width,
    height,
    compact,
    chatSize,
    dockHeight,
    camera,
    room.crew.map(({ id, name, x, z }) => [id, name, x, z]),
    room.fires?.map(({ site, start, model }) => [site, start, model?.seats.length]),
    room.ox,
    room.oy,
    room.focus,
    selected?.id,
  ]);
  const [target, setTarget] = useState({ key, room });
  if (target.key !== key) setTarget({ key, room });
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const fail = useCallback(() => setFailed(true), [setFailed]);
  const recover = useCallback(() => {
    setFailed(false);
    setRetry((n) => n + 1);
  }, [setFailed, setRetry]);
  const rendererFactory = props.createRenderer ?? createJourneyRenderer;
  const [lastFactory, setLastFactory] = useState(() => rendererFactory);
  if (lastFactory !== rendererFactory) {
    setLastFactory(() => rendererFactory);
    if (failed) setFailed(false);
  }
  const lost = failed || !!props.graphicsLost;
  const { onRecovery, onAnchorChange } = props;
  useLayoutEffect(() => onRecovery?.(lost), [onRecovery, lost]);
  const [tracking, setTracking] = useState(false);
  const pose = {
    ...useGlide(target.room, covered || lost, preferences.reduced || dragging || tracking),
    crew: room.crew,
    fires: room.fires,
    reducedMotion: preferences.reduced || preferences.paused,
    night: !preferences.day,
  };
  const cueZoom = pose.scale / normal;
  const cueLines = cueZoom < 0.8 ? 0 : cueZoom < 1.25 ? 1 : cueZoom < 1.7 ? 2 : 3;
  const setProximity = props.audio?.setProximity;
  const proximity = setProximity ? campProximity(pose, (width - viewWidth) / 2, (72 + viewHeight - height) / 2) : 0;
  useLayoutEffect(() => {
    setProximity?.(proximity);
  }, [setProximity, proximity]);
  const selectedHit = !lost && pose.focus !== null ? pose.hits[pose.focus] : null;
  const x = selectedHit?.x,
    y = selectedHit?.y,
    size = selectedHit?.size;
  useLayoutEffect(() => {
    onAnchorChange?.(x !== undefined && y !== undefined && size !== undefined ? { x, y, size, width, height } : null);
  }, [x, y, size, width, height, onAnchorChange]);

  const drag = useRef<{ x: number; y: number; startX: number; startY: number; moved: boolean } | null>(null);
  const section = useRef<HTMLElement>(null);
  const [options, setOptions] = useState(false);
  const compass = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  if (options && (covered || blocked)) setOptions(false);
  useLayoutEffect(() => {
    if (!options) return;
    function dismiss(event: Event) {
      if (
        event.target instanceof Node &&
        !compass.current?.contains(event.target) &&
        !strip.current?.contains(event.target)
      )
        setOptions(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOptions(false);
        compass.current?.focus();
      }
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [options]);
  const fingers = useRef<{ x: number; y: number; span: number; time: number; moved: boolean } | null>(null);
  function midpoint(touches: React.TouchList) {
    const [a, b] = [touches[0], touches[1]];
    return {
      x: (a.clientX + b.clientX) / 2,
      y: (a.clientY + b.clientY) / 2,
      span: Math.max(5, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    };
  }
  const notch = useEffectEvent((delta: number) => move(delta < 0 ? 'in' : 'out'));
  function pinch(x: number, y: number, factor: number, dx = 0, dy = 0) {
    if (!section.current || !Number.isFinite(factor) || factor <= 0) return;
    const bounds = section.current.getBoundingClientRect();
    move({ dx, dy, pinch: { factor, x: x - bounds.left - width / 2, y: y - bounds.top - height / 2 } });
  }
  const suppressTap = useRef(false);
  const track = useEffectEvent((x: number, y: number, dx: number, dy: number, factor: number) => {
    setTracking(true);
    pinch(x, y, factor, dx, dy);
  });
  useLayoutEffect(() => {
    const node = section.current!;
    if (covered || blocked || lost) return;
    let end: ReturnType<typeof setTimeout> | undefined;
    let safariScale = 0;
    function follow(x: number, y: number, dx: number, dy: number, factor: number) {
      track(x, y, dx, dy, factor);
      clearTimeout(end);
      end = setTimeout(() => setTracking(false), 130);
    }
    // A passive React listener cannot suppress browser zoom on trackpad pinch.
    function wheel(e: WheelEvent) {
      if (e.metaKey || (!e.deltaX && !e.deltaY) || (e.ctrlKey && e.deltaMode !== 0)) return;
      e.preventDefault();
      if (safariScale || fingers.current) return;
      if (e.ctrlKey) follow(e.clientX, e.clientY, 0, 0, Math.exp(-0.01 * e.deltaY));
      // WheelEvent does not expose the device. Preserve coarse vertical mouse notches.
      else if (!e.deltaX && (e.deltaMode !== 0 || (Math.abs(e.deltaY) >= 100 && e.deltaY % 10 === 0))) notch(e.deltaY);
      else follow(e.clientX, e.clientY, -e.deltaX, -e.deltaY, 1);
    }
    // Desktop Safari supplies cumulative GestureEvent.scale instead of ctrl+wheel.
    function gesture(event: Event) {
      if (fingers.current) return;
      event.preventDefault();
      const e = event as MouseEvent & { scale: number };
      if (e.type === 'gesturechange' && safariScale) follow(e.clientX, e.clientY, 0, 0, e.scale / safariScale);
      safariScale = e.type === 'gestureend' ? 0 : e.scale;
    }
    node.addEventListener('wheel', wheel, { passive: false });
    const events = ['gesturestart', 'gesturechange', 'gestureend'];
    for (const name of events) node.addEventListener(name, gesture, { passive: false });
    return () => {
      clearTimeout(end);
      fingers.current = null;
      drag.current = null;
      setDragging(false);
      setTracking(false);
      node.removeEventListener('wheel', wheel);
      for (const name of events) node.removeEventListener(name, gesture);
    };
  }, [covered, blocked, lost, selected?.id, homeId]);
  return (
    <section
      ref={section}
      aria-label={t('outback.camera.region', 'Camp')}
      inert={blocked || covered}
      data-bearing={(pose.angle * 180) / Math.PI}
      data-traveling={
        pose.ox !== room.ox || pose.oy !== room.oy || pose.angle !== room.angle || pose.scale !== room.scale
      }
      data-scale={pose.scale}
      data-ox={pose.ox}
      data-oy={pose.oy}
      data-camp-tone={lightTone ? 'light' : 'dark'}
      style={{
        position: 'absolute',
        inset: 0,
        // Let recovery controls sit above the conversation without lifting the canvas over it.
        isolation: lost ? 'auto' : 'isolate',
        overflow: 'hidden',
        touchAction: 'none',
        cursor: dragging ? 'grabbing' : hoveredFire ? 'pointer' : 'grab',
        background: lightTone ? '#b56c46' : '#232831',
      }}
      onKeyDownCapture={(e) => keyMove(e.nativeEvent)}
      onClickCapture={(e) => {
        if (suppressTap.current && e.detail > 0) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onTouchStart={(e) => {
        suppressTap.current = e.touches.length > 1;
        if (
          e.touches.length !== 2 ||
          blocked ||
          covered ||
          lost ||
          Array.from(e.touches).some((t) => t.target instanceof Node && !e.currentTarget.contains(t.target))
        ) {
          fingers.current = null;
          setDragging(false);
          return;
        }
        fingers.current = { ...midpoint(e.touches), time: e.timeStamp, moved: false };
      }}
      onTouchMove={(e) => {
        const prev = fingers.current;
        if (!prev || e.touches.length !== 2) return;
        const point = midpoint(e.touches);
        const dx = point.x - prev.x,
          dy = point.y - prev.y;
        if (!prev.moved && Math.hypot(dx, dy) < 5 && Math.abs(point.span - prev.span) < 4) return;
        fingers.current = { ...point, moved: true, time: prev.time };
        setDragging(true);
        pinch(prev.x, prev.y, point.span / prev.span, dx, dy);
      }}
      onTouchEnd={(e) => {
        const prev = fingers.current;
        fingers.current = null;
        setDragging(false);
        if (!prev || prev.moved || e.timeStamp - prev.time > 500) return;
        const bounds = e.currentTarget.getBoundingClientRect();
        move({ dx: bounds.left + width - viewWidth / 2 - prev.x, dy: bounds.top + viewHeight / 2 - prev.y });
      }}
      onTouchCancel={() => {
        fingers.current = null;
        setDragging(false);
      }}
      onPointerDown={(e) => {
        if (e.pointerType !== 'touch') suppressTap.current = false;
        if (e.pointerType !== 'touch' && e.target instanceof HTMLCanvasElement) {
          drag.current = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, moved: false };
          setDragging(true);
          e.currentTarget.setPointerCapture(e.pointerId);
        }
      }}
      onPointerMove={(e) => {
        if (drag.current !== null) {
          if (Math.hypot(e.clientX - drag.current.startX, e.clientY - drag.current.startY) > 5) {
            drag.current.moved = true;
          }
          if (e.shiftKey || !homeId) move((e.clientX - drag.current.x) * 0.01);
          else move({ dx: e.clientX - drag.current.x, dy: e.clientY - drag.current.y });
          drag.current.x = e.clientX;
          drag.current.y = e.clientY;
        } else if (e.pointerType !== 'touch' && section.current && pose.scale > 4) {
          // Invert exact orthographic projection to feed real-time world cursor into Look-At IK (zero React re-renders!).
          const bounds = section.current.getBoundingClientRect();
          const mx = e.clientX - bounds.left;
          const my = e.clientY - bounds.top;
          const u = (mx - width / 2 - pose.ox) / pose.scale;
          const v = (my - height / 2 - pose.oy) / (pose.scale * 0.5);
          const wx = u * pose.cos + v * pose.sin;
          const wz = -u * pose.sin + v * pose.cos;
          liveRef.current.cursor = { x: wx, z: wz };
          const fires = pose.fires?.length ? pose.fires : [{ site: 'default', x: 0, z: 0, start: 0 }];
          const hitFire =
            !hoveredId && e.target instanceof HTMLCanvasElement && pose.scale >= 24
              ? (fires.find((f) => Math.hypot(wx - f.x, wz - f.z) < 1.38) ?? null)
              : null;
          if ((hitFire?.site ?? null) !== (hoveredFire?.site ?? null)) {
            setHoveredFire(hitFire ? { site: hitFire.site, x: hitFire.x, z: hitFire.z } : null);
          }
        }
      }}
      onPointerUp={(e) => {
        if (drag.current !== null) {
          const wasClick = !drag.current.moved;
          drag.current = null;
          setDragging(false);
          if (wasClick && section.current && pose.scale >= 6) {
            const bounds = section.current.getBoundingClientRect();
            const u = (e.clientX - bounds.left - width / 2 - pose.ox) / pose.scale;
            const v = (e.clientY - bounds.top - height / 2 - pose.oy) / (pose.scale * 0.5);
            const wx = u * pose.cos + v * pose.sin;
            const wz = -u * pose.sin + v * pose.cos;
            const fires = pose.fires?.length ? pose.fires : [{ site: 'default', x: 0, z: 0, start: 0 }];
            const fireHitRadius = pose.scale < 24 ? 6.5 : 1.48;
            const hitFire = fires.find((f) => Math.hypot(wx - f.x, wz - f.z) < fireHitRadius);
            if (hitFire) {
              if (pose.scale >= 24) stokeCampfire({ site: hitFire.site, x: hitFire.x, z: hitFire.z });
              if (pose.scale < 24 && hitFire.site === homeId) {
                setCamp((prev) => ({ ...prev, zoom: 1, panX: 0, panY: 0 }));
                setChat(null);
              } else if (homeId && hitFire.site !== homeId && props.onSelectCamp) {
                const idx = fires.findIndex((f) => f.site === hitFire.site);
                const lead = occupants
                  .slice(hitFire.start, fires[idx + 1]?.start)
                  .find((m): m is SceneSession => Boolean(m));
                if (lead) props.onSelectCamp(hitFire.site, lead.id);
              }
            }
          }
        }
      }}
      onPointerLeave={() => {
        liveRef.current.cursor = null;
        if (hoveredFire) setHoveredFire(null);
      }}
      onLostPointerCapture={() => {
        if (drag.current !== null) setDragging(false);
        drag.current = null;
      }}
    >
      <style>{campStyles}</style>
      {props.scenery && (
        <img src={props.scenery.src} alt="" draggable={false} className="absolute inset-0 size-full object-cover" />
      )}
      <CampCanvas
        key={retry}
        createRenderer={rendererFactory}
        customScenery={!!props.scenery}
        lightMode={lightMode}
        room={pose}
        retry={retry}
        liveRef={liveRef}
        fail={fail}
        recover={recover}
        paused={preferences.paused || preferences.reduced || covered || lost}
        speaking={!!selected?.speaking}
      />
      {hoveredFire && !dragging && !lost && !covered && !blocked && (
        <div
          aria-hidden="true"
          className="journey-glass"
          style={{
            position: 'absolute',
            left: width / 2 + pose.ox + pose.scale * (hoveredFire.x * pose.cos - hoveredFire.z * pose.sin),
            top:
              height / 2 +
              pose.oy +
              pose.scale * 0.5 * (hoveredFire.z * pose.cos + hoveredFire.x * pose.sin) -
              pose.scale * 1.35,
            transform: 'translate(-50%, -100%)',
            padding: '4px 10px',
            fontSize: 11,
            fontWeight: 500,
            pointerEvents: 'none',
            zIndex: 28,
            whiteSpace: 'nowrap',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: '#ffb84d',
              boxShadow: '0 0 8px rgba(255, 184, 77, 0.75)',
            }}
          />
          <span>{t('outback.fire.stoke', 'Click to stoke campfire')}</span>
        </div>
      )}
      {props.liveSignals && !lost && !covered && !blocked && (
        <CampSignals room={pose} still={pose.reducedMotion} onActiveChange={setLiveSignalPairs} />
      )}
      {lost ? (
        <div className="journey-glass z-40" style={{ position: 'absolute', top: 84, left: 12, padding: 12 }}>
          {t('outback.camera.paused', 'Graphics paused.')}
          <button
            onClick={() => {
              setFailed(false);
              setRetry((r) => r + 1);
              props.retryGraphics?.();
            }}
          >
            {t('outback.camera.retry', 'Retry')}
          </button>{' '}
          <button onClick={props.onSettings}>{t('outback.camera.appearance', 'Appearance')}</button>
        </div>
      ) : (
        (() => {
          // Greedy priority screen-space cue collision culling so mobile & clustered views never stack overlapping pills!
          const collapsedCues = new Set<string>();
          const placedBoxes: { l: number; r: number; t: number; b: number; ownerId?: string }[] = [];
          // On compact mobile viewports, reserve each actor's nameplate box so running cues never collide over names.
          if (compact) {
            occupants.forEach((s, i) => {
              const hit = pose.hits[i];
              if (!hit || !s) return;
              const nameW = Math.max(46, (s.assistant || s.title || s.id).length * 7 + 26);
              placedBoxes.push({
                ownerId: s.id,
                l: hit.x - nameW / 2,
                r: hit.x + nameW / 2,
                t: hit.labelY + 2,
                b: hit.labelY + 24,
              });
            });
          }
          const candidates = occupants
            .map((s, i) => {
              const hit = pose.hits[i];
              if (!hit || !s) return null;
              const count = (s.approvals ?? 0) + (s.feedback ?? 0);
              const active = s.id === selected?.id;
              const isHovered = s.id === hoveredId;
              const hasCue = count > 0 || (Boolean(s.cue) && s.running);
              if (!hasCue) return null;
              const headPct = { Moth: 78, Pip: 76, Po: 72, Mira: 64, Tuck: 62 }[pose.crew[i].name ?? ''] ?? 70;
              const cueW =
                count > 0 ? 96 : Math.min(compact ? 142 : 168, Math.max(76, (s.cue?.length ?? 8) * 5.8 + 24));
              const cueTop = hit.labelY - (hit.size * headPct) / 100 - 26;
              const prio = (count > 0 ? 3000 : 0) + (active ? 2000 : 0) + (isHovered ? 1500 : 0) + hit.labelY;
              return {
                id: s.id,
                collapsible: count === 0 && !active && !isHovered,
                l: hit.x - cueW / 2,
                r: hit.x + cueW / 2,
                t: cueTop,
                b: cueTop + 22,
                prio,
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
            .sort((a, b) => b.prio - a.prio);
          for (const c of candidates) {
            const overlaps = placedBoxes.some(
              (b) => b.ownerId !== c.id && !(c.r + 3 < b.l || c.l - 3 > b.r || c.b + 2 < b.t || c.t - 2 > b.b),
            );
            if (overlaps && c.collapsible) collapsedCues.add(c.id);
            else placedBoxes.push({ l: c.l, r: c.r, t: c.t, b: c.b, ownerId: c.id });
          }
          return occupants.map((s, i) => {
            const hit = pose.hits[i];
            if (
              !hit ||
              !s ||
              (s.location &&
                (hit.x < -hit.size ||
                  hit.x > width + hit.size ||
                  hit.labelY < -hit.size ||
                  hit.labelY > height + hit.size))
            )
              return null;
            const active = s.id === selected?.id;
            const isHovered = s.id === hoveredId;
            const cueCollapsed = collapsedCues.has(s.id);
            const custom = pose.crew[i].name === 'Portrait';
            const multiCampOverview = (pose.fires?.length ?? 0) > 1 && pose.scale < 24;
            const overview = !!s.location && pose.scale < 26;
            const avatar = !overview && s.hasProfile && s.portrait;
            const crowded = pose.hits.some(
              (other) =>
                other &&
                other !== hit &&
                Math.abs(other.x - hit.x) < Math.max(52, pose.scale * 2.35) &&
                other.labelY > hit.labelY &&
                other.labelY - hit.labelY < pose.scale * 2.2 + 26,
            );
            const headBlocked = pose.hits.some(
              (other) =>
                other &&
                other !== hit &&
                Math.abs(other.x - hit.x) < Math.max(82, pose.scale * 1.45) &&
                other.labelY < hit.labelY &&
                hit.labelY - other.labelY < hit.size + 46,
            );
            const headPct = { Moth: 78, Pip: 76, Po: 72, Mira: 64, Tuck: 62 }[pose.crew[i].name ?? ''] ?? 70;
            // Prevent zoomed-in overhead cues (like Moth near the top-right) from colliding with the top HUD chrome!
            const projectedCueTop = hit.labelY - (hit.size * headPct) / 100 - 34;
            const topHudBlocked = projectedCueTop < 64;
            const label = s.assistant || s.title || s.id;
            const count = (s.approvals ?? 0) + (s.feedback ?? 0);
            const request = s.approvals
              ? s.feedback
                ? t('outback.pet.both', 'Approval + feedback')
                : t('outback.pet.approval', 'Approval')
              : t('outback.pet.feedback', 'Feedback');
            const duplicate = sessions.some((other) => other.id !== s.id && other.assistant === s.assistant);
            return (
              <button
                key={s.id}
                data-studio-session={s.id}
                data-hovered={isHovered || undefined}
                className="journey-actor"
                aria-label={label + ' · ' + s.title + (duplicate ? ' · ' + s.id : '')}
                aria-describedby={count || s.cue ? `pet-status-${s.id}` : undefined}
                aria-current={active || undefined}
                aria-pressed={active}
                onPointerEnter={() => {
                  if (hoveredFire) setHoveredFire(null);
                  setHoveredId(s.id);
                }}
                onPointerLeave={() => {
                  if (hoveredId === s.id) setHoveredId(null);
                }}
                onClick={() => {
                  triggerReact(s.id, count > 0 ? 'gold' : 'jade');
                  props.select(s.id);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  triggerReact(s.id, 'gold');
                }}
                style={{
                  position: 'absolute',
                  left: hit.x,
                  top: hit.labelY,
                  width: Math.max(44, pose.scale * 1.65),
                  height: hit.size,
                  transform: 'translate(-50%,-100%)',
                  cursor: 'pointer',
                  zIndex: active ? 20 : Math.round((hit.labelY / height) * 10) + 8,
                  background: 'transparent',
                  border: 0,
                  padding: 0,
                }}
              >
                {count > 0 ? (
                  <span
                    id={`pet-status-${s.id}`}
                    data-pet-attention=""
                    hidden={multiCampOverview}
                    className="journey-glass flex w-max items-center gap-1.5 rounded-full text-xs font-semibold"
                    style={
                      headBlocked || topHudBlocked
                        ? {
                            position: 'absolute',
                            top: 'calc(100% + 32px)',
                            left: '50%',
                            transform: 'translateX(-50%)',
                            padding: '4px 11px 4px 5px',
                            pointerEvents: 'none',
                          }
                        : {
                            position: 'absolute',
                            bottom: `calc(${headPct}% + 6px)`,
                            left: '50%',
                            transform: 'translateX(-50%)',
                            padding: '4px 11px 4px 5px',
                            pointerEvents: 'none',
                          }
                    }
                  >
                    <span
                      className="grid min-h-4 min-w-4 place-items-center rounded-full px-1 text-[11px] font-semibold"
                      style={
                        lightTone
                          ? { background: '#94432d', color: '#faf4ec' }
                          : { background: '#eaa891', color: '#232831' }
                      }
                    >
                      {count}
                    </span>
                    <span className={cueLines ? 'pr-0.5 font-medium' : 'sr-only'}>{request}</span>
                  </span>
                ) : (
                  s.cue && (
                    <span className="sr-only" id={`pet-status-${s.id}`}>
                      {s.running ? s.cue : t('outback.pet.sleeping', 'Sleeping, not restarted')}
                    </span>
                  )
                )}
                {!count &&
                  !multiCampOverview &&
                  s.cue &&
                  (!s.location || pose.scale >= 26 || (s.running && pose.scale >= 16)) && (
                    <span
                      aria-hidden="true"
                      className={s.running ? 'journey-glass' : 'journey-sleep'}
                      data-drifting={
                        (!s.running && !preferences.paused && !preferences.reduced && !covered && !lost) || undefined
                      }
                      data-pet-cue={s.running ? 'working' : 'sleep'}
                      data-cue-below={topHudBlocked && s.running ? '' : undefined}
                      style={{
                        position: 'absolute',
                        ...(topHudBlocked && s.running
                          ? { top: 'calc(100% + 32px)', marginBottom: 0 }
                          : { bottom: `${headPct}%` }),
                        left: '50%',
                        transform: 'translateX(-50%)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        width: 'max-content',
                        maxWidth: s.running
                          ? Math.min(
                              viewWidth * 0.72,
                              Math.max(compact ? 124 : 240, (compact ? 124 : 240) * cueZoom),
                              compact ? 164 : 360,
                            )
                          : compact
                            ? 98
                            : 156,
                        whiteSpace: 'nowrap',
                        padding:
                          s.running && (!cueLines || cueCollapsed) ? '5px' : compact ? '3px 8px' : '4.5px 10.5px',
                        fontSize: (compact ? 10 : 11.5) + (s.running && cueLines > 1 ? 0.5 : 0),
                        fontWeight: 500,
                        pointerEvents: 'none',
                      }}
                    >
                      {s.running ? (
                        <WorkingCue
                          id={s.id}
                          fallback={s.cue}
                          lines={cueCollapsed ? 0 : cueLines}
                          lightTone={lightTone}
                        />
                      ) : (
                        [0, 1, 2].map((step) => (
                          <span
                            key={step}
                            style={{
                              fontSize: (compact ? 12 : 15) + 3 * step,
                              fontWeight: 800,
                              position: 'relative',
                              bottom: step * 3 - 5,
                              animationDelay: `${-0.45 - step * 0.72 - (i % 5) * 0.51}s`,
                            }}
                          >
                            {s.cue?.[step]}
                          </span>
                        ))
                      )}
                    </span>
                  )}
                {custom && (
                  <span
                    className="journey-glass"
                    data-profile={s.profile}
                    style={{ display: 'grid', placeItems: 'center', aspectRatio: '1' }}
                  >
                    {s.portrait ?? (
                      <img alt="" className="size-full rounded-full" src={crewPortrait(s.profile, 'face').src} />
                    )}
                  </span>
                )}
                <span
                  hidden={
                    multiCampOverview ||
                    (!!s.location && pose.scale < 26 && !active && pose.fires?.every((f) => f.start !== i))
                  }
                  className={
                    crowded ? 'journey-glass journey-nameplate journey-crowded' : 'journey-glass journey-nameplate'
                  }
                  style={{
                    position: 'absolute',
                    top: '100%',
                    left: '50%',
                    transform: 'translateX(-50%)',
                    maxWidth: Math.max(68, pose.scale * 2.55) + (avatar ? 24 : 0),
                    overflow: 'hidden',
                    whiteSpace: 'nowrap',
                    textOverflow: 'ellipsis',
                    padding: avatar ? '3.5px 11px 3.5px 4px' : '3.5px 11px',
                    fontSize: 12,
                    fontWeight: active ? 600 : 500,
                    background: active
                      ? lightTone
                        ? 'rgba(69, 93, 45, 0.14)'
                        : 'rgba(166, 192, 132, 0.18)'
                      : undefined,
                    borderColor: active
                      ? lightTone
                        ? 'rgba(69, 93, 45, 0.78)'
                        : 'rgba(166, 192, 132, 0.78)'
                      : count > 0
                        ? lightTone
                          ? 'rgba(148, 67, 45, 0.48)'
                          : 'rgba(234, 168, 145, 0.48)'
                        : undefined,
                    boxShadow: active
                      ? lightTone
                        ? '0 0 0 2px rgba(69, 93, 45, 0.16), 0 6px 18px rgba(36, 30, 25, 0.16)'
                        : '0 0 0 2px rgba(166, 192, 132, 0.2), 0 8px 22px rgba(8, 10, 16, 0.4)'
                      : undefined,
                  }}
                >
                  <span className="flex items-center gap-1.5">
                    {avatar ? (
                      <span
                        aria-hidden="true"
                        className="size-5 shrink-0 overflow-hidden rounded-full [&_img]:size-full [&_img]:object-cover"
                      >
                        {avatar}
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className={s.running && !count ? 'journey-live-dot' : undefined}
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          flexShrink: 0,
                          background:
                            count > 0
                              ? lightTone
                                ? '#94432d'
                                : '#eaa891'
                              : s.running || active
                                ? lightTone
                                  ? '#455d2d'
                                  : '#a6c084'
                                : lightTone
                                  ? 'rgba(88, 77, 67, 0.45)'
                                  : 'rgba(154, 164, 184, 0.5)',
                        }}
                      />
                    )}
                    <span className="truncate">{overview && s.location ? s.location.name : s.label || label}</span>
                  </span>
                </span>
              </button>
            );
          });
        })()
      )}
      {!lost &&
        !covered &&
        !blocked &&
        (pose.fires?.length ?? 0) > 1 &&
        (() => {
          const fires = pose.fires!;
          const project = (wx: number, wz: number) => ({
            x: width / 2 + pose.ox + pose.scale * (wx * pose.cos - wz * pose.sin),
            y: height / 2 + pose.oy + pose.scale * 0.5 * (wz * pose.cos + wx * pose.sin),
          });
          const homeFire = fires.find((f) => f.site === homeId) ?? fires[0];
          const homePos = project(homeFire.x, homeFire.z);
          const homeOffscreen =
            homePos.x < 36 || homePos.x > width - 36 || homePos.y < 68 || homePos.y > height - dockHeight - 28;
          const centerX = width / 2;
          const dx = homePos.x - centerX;
          const dy = homePos.y - height / 2;
          const wayAngle = Math.atan2(dy, dx);
          const arrow =
            Math.abs(dx) > Math.abs(dy) * 1.5
              ? dx > 0
                ? '→'
                : '←'
              : Math.abs(dy) > Math.abs(dx) * 1.5
                ? dy > 0
                  ? '↓'
                  : '↑'
                : dx > 0
                  ? dy > 0
                    ? '↘'
                    : '↗'
                  : dy > 0
                    ? '↙'
                    : '↖';
          const availW = Math.max(240, width);
          const padX = Math.min(availW / 2 - 96, Math.max(96, availW * 0.42));
          const padY = Math.min((height - dockHeight) / 2 - 64, Math.max(64, (height - dockHeight) * 0.38));
          const edgeX = Math.max(108, Math.min(width - 108, centerX + Math.cos(wayAngle) * padX));
          const edgeY = Math.max(82, Math.min(height - dockHeight - 44, height / 2 + Math.sin(wayAngle) * padY));
          return (
            <>
              {fires.map((fire, idx) => {
                const members = occupants
                  .slice(fire.start, fires[idx + 1]?.start)
                  .filter((m): m is SceneSession => Boolean(m));
                if (!members.length) return null;
                const isHome = fire.site === homeId;
                const isOverview = pose.scale < 24;
                if (isHome && !isOverview) return null;
                const pos = project(fire.x, fire.z);
                if (pos.x < -40 || pos.x > width + 80 || pos.y < 52 || pos.y > height - dockHeight + 24) return null;
                const campName = fire.name || members[0].location?.name || 'Camp';
                const runningCount = members.filter((m) => m.running).length;
                const approvalsCount = members.reduce((sum, m) => sum + (m.approvals ?? 0), 0);
                const feedbackCount = members.reduce((sum, m) => sum + (m.feedback ?? 0), 0);
                const attnCount = approvalsCount + feedbackCount;
                const attnMember = members.find((m) => (m.approvals ?? 0) + (m.feedback ?? 0) > 0);
                const attnLabel = approvalsCount
                  ? feedbackCount
                    ? t('outback.pet.both', 'Approval + feedback')
                    : t('outback.pet.approval', 'Approval')
                  : t('outback.pet.feedback', 'Feedback');
                const lead = attnMember ?? members.find((m) => m.running) ?? members[0];
                const isHovered = hoveredCamp === fire.site;
                const microActivity = runningCount > 0 ? lead.cue : undefined;
                // Anchor overview labels cleanly just below the campfire so tents, yurts, crew & river bridges stay unobstructed!
                const anchor = isOverview ? project(fire.x, fire.z + 5.1) : pos;
                const pinY = isOverview
                  ? Math.min(height - dockHeight - 22, Math.max(76, anchor.y))
                  : pos.y - Math.max(22, pose.scale * 4.1);
                if (!isOverview && pinY < 86) return null;
                return (
                  <div
                    key={fire.site}
                    data-hovered={isHovered ? 'true' : undefined}
                    className="group flex flex-col items-center transition-transform duration-150 hover:scale-[1.04]"
                    onPointerEnter={() => setHoveredCamp(fire.site)}
                    onPointerLeave={() => setHoveredCamp((cur) => (cur === fire.site ? null : cur))}
                    style={{
                      position: 'absolute',
                      left: anchor.x,
                      top: pinY,
                      transform: isOverview
                        ? `translate(-50%, 0)${isHovered ? ' scale(1.05)' : ''}`
                        : 'translate(-50%, -100%)',
                      zIndex: isHovered ? 31 : isHome ? 27 : attnCount > 0 ? 26 : 25,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {isOverview && (
                      <>
                        <span
                          aria-hidden="true"
                          style={{
                            width: 4,
                            height: 4,
                            borderRadius: '50%',
                            background:
                              isHome || isHovered
                                ? lightTone
                                  ? '#455d2d'
                                  : '#a6c084'
                                : attnCount > 0
                                  ? lightTone
                                    ? '#94432d'
                                    : '#eaa891'
                                  : lightTone
                                    ? 'rgba(92, 76, 62, 0.55)'
                                    : 'rgba(216, 222, 233, 0.5)',
                          }}
                        />
                        <span
                          aria-hidden="true"
                          style={{
                            width: 1,
                            height: 6,
                            background:
                              isHome || isHovered
                                ? lightTone
                                  ? 'rgba(69, 93, 45, 0.65)'
                                  : 'rgba(166, 192, 132, 0.65)'
                                : lightTone
                                  ? 'rgba(92, 76, 62, 0.35)'
                                  : 'rgba(216, 222, 233, 0.3)',
                          }}
                        />
                      </>
                    )}
                    <div
                      className="journey-glass flex flex-col items-start text-[11.5px] font-semibold tracking-tight"
                      style={{
                        borderRadius: 11,
                        padding: isOverview && microActivity ? '4.5px 9px 5px' : '4.5px 9.5px',
                        maxWidth: 196,
                        borderColor:
                          isHome || isHovered
                            ? lightTone
                              ? 'rgba(69, 93, 45, 0.85)'
                              : 'rgba(166, 192, 132, 0.85)'
                            : attnCount > 0
                              ? lightTone
                                ? 'rgba(148, 67, 45, 0.62)'
                                : 'rgba(234, 168, 145, 0.65)'
                              : undefined,
                        boxShadow:
                          isHome || isHovered
                            ? lightTone
                              ? '0 0 0 1.5px rgba(69, 93, 45, 0.22), 0 8px 22px rgba(38, 28, 22, 0.22)'
                              : '0 0 0 1.5px rgba(166, 192, 132, 0.28), 0 10px 26px rgba(8, 10, 16, 0.56)'
                            : undefined,
                      }}
                    >
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          data-camp-signpost={fire.site}
                          className="flex cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-inherit"
                          onClick={() => {
                            if (isHome) {
                              setCamp((prev) => ({ ...prev, zoom: 1, panX: 0, panY: 0 }));
                              setChat(null);
                              return;
                            }
                            if (props.onSelectCamp) props.onSelectCamp(fire.site, lead.id);
                            else props.select(lead.id);
                          }}
                        >
                          <span
                            aria-hidden="true"
                            className={runningCount > 0 || attnCount > 0 ? 'animate-pulse' : undefined}
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: '50%',
                              flexShrink: 0,
                              background:
                                attnCount > 0
                                  ? lightTone
                                    ? '#94432d'
                                    : '#eaa891'
                                  : runningCount > 0
                                    ? lightTone
                                      ? '#455d2d'
                                      : '#a6c084'
                                    : lightTone
                                      ? '#9d886f'
                                      : '#9aa4b8',
                            }}
                          />
                          <span>{campName}</span>
                          <span
                            style={{
                              opacity: 0.62,
                              fontWeight: 500,
                              fontSize: 10.5,
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {members.length}
                          </span>
                        </button>
                        {attnCount > 0 && attnMember && (
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              if (props.onSelectCamp) {
                                props.onSelectCamp(fire.site, attnMember.id);
                              } else {
                                props.select(attnMember.id);
                              }
                            }}
                            title={`${attnLabel} (${attnCount})`}
                            className="cursor-pointer rounded border-0 px-1.5 py-0.25 text-[9.5px] font-semibold transition-opacity hover:opacity-85"
                            style={
                              lightTone
                                ? { background: 'rgba(148, 67, 45, 0.15)', color: '#94432d' }
                                : { background: 'rgba(234, 168, 145, 0.2)', color: '#eaa891' }
                            }
                          >
                            {attnCount} {attnLabel}
                          </button>
                        )}
                      </div>
                      {isOverview && microActivity && (
                        <span
                          className="mt-0.5 font-mono text-[9.5px] font-normal"
                          style={{
                            opacity: 0.76,
                            display: 'block',
                            maxWidth: 174,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {microActivity}
                        </span>
                      )}
                    </div>
                    {!isOverview && (
                      <>
                        <span
                          aria-hidden="true"
                          style={{
                            width: 1,
                            height: 8,
                            background: lightTone ? 'rgba(92, 76, 62, 0.4)' : 'rgba(216, 222, 233, 0.35)',
                          }}
                        />
                        <span
                          aria-hidden="true"
                          style={{
                            width: 4.5,
                            height: 4.5,
                            borderRadius: '50%',
                            background:
                              attnCount > 0
                                ? lightTone
                                  ? '#94432d'
                                  : '#eaa891'
                                : lightTone
                                  ? 'rgba(92, 76, 62, 0.65)'
                                  : 'rgba(216, 222, 233, 0.65)',
                          }}
                        />
                      </>
                    )}
                  </div>
                );
              })}
              {homeOffscreen && (
                <button
                  type="button"
                  data-camp-wayfinder=""
                  className="journey-glass flex items-center gap-1.5 rounded-full text-xs font-semibold"
                  onClick={() => move('reset')}
                  style={{
                    position: 'absolute',
                    left: edgeX,
                    top: edgeY,
                    transform: 'translate(-50%, -50%)',
                    padding: '6px 12px',
                    zIndex: 32,
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                  }}
                >
                  <span aria-hidden="true">{arrow}</span>
                  <span>{homeFire.name || 'Return to camp'}</span>
                </button>
              )}
            </>
          );
        })()}
      <div
        style={{
          position: 'absolute',
          right: compact ? 10 : 16,
          top: compact ? 12 : 14,
          bottom: dockHeight + 14,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          pointerEvents: 'none',
          zIndex: 40,
          fontSize: 18,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: compact ? 6 : 8,
            pointerEvents: 'none',
            flexShrink: 0,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: compact ? 6 : 8,
              pointerEvents: 'auto',
              flexShrink: 0,
            }}
          >
            {props.audio && (
              <button
                type="button"
                className="journey-glass relative grid place-items-center"
                aria-label={t('outback.audio.label', 'Camp ambience and greetings')}
                aria-pressed={props.audio.enabled}
                title={
                  props.audio.enabled
                    ? t('outback.audio.off', 'Mute camp ambience and greetings')
                    : t('outback.audio.on', 'Enable camp ambience and greetings')
                }
                onClick={props.audio.toggle}
              >
                <VolumeIcon size={17} aria-hidden="true" />
                {!props.audio.enabled && (
                  <span aria-hidden="true" className="absolute h-0.5 w-5 -rotate-45 bg-current" />
                )}
              </button>
            )}
            {props.audio?.unavailable && (
              <output className="journey-glass absolute top-14 right-0 w-max px-3 py-2 text-sm">
                {t('outback.audio.failed', 'Sound unavailable. Try again.')}
              </output>
            )}
            <div className="journey-glass journey-capsule" style={{ pointerEvents: 'auto', flexShrink: 0 }}>
              <button
                disabled={camera.zoom <= zoomRange.min}
                aria-label={t('outback.camera.zoomOut', 'Zoom out')}
                title={t('outback.camera.zoomOut', 'Zoom out')}
                onClick={() => move('out')}
                style={{ fontSize: 16, fontWeight: 500 }}
              >
                −
              </button>
              <span
                aria-hidden="true"
                style={{
                  width: 1,
                  height: 14,
                  background: lightTone ? 'rgba(152, 134, 118, 0.35)' : 'rgba(236, 239, 244, 0.14)',
                }}
              />
              <button
                disabled={camera.zoom >= (selected && !homeId ? 1.1 : zoomRange.max)}
                aria-label={t('outback.camera.zoomIn', 'Zoom in')}
                onClick={() => move('in')}
                style={{ fontSize: 16, fontWeight: 500 }}
              >
                +
              </button>
            </div>
          </div>
          <fieldset
            className="journey-glass journey-capsule"
            aria-label={t('outback.lighting.group', 'Camp lighting')}
            style={{ pointerEvents: 'auto', flexShrink: 0 }}
          >
            {(
              [
                [
                  'morning',
                  t('outback.lighting.morning', 'Morning'),
                  <svg
                    key="i"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="4" />
                    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
                  </svg>,
                ],
                [
                  'golden',
                  t('outback.lighting.golden', 'Dusk'),
                  <svg
                    key="i"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="M12 10V3M5.22 10.22l1.42 1.42M18.78 10.22l-1.42 1.42M3 17h18M7 17a5 5 0 0 1 10 0" />
                  </svg>,
                ],
                [
                  'night',
                  t('outback.lighting.night', 'Night'),
                  <svg
                    key="i"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    aria-hidden="true"
                  >
                    <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
                  </svg>,
                ],
              ] as const
            ).map(([mode, text, icon]) => {
              const activeMode =
                lightMode === mode ||
                (lightMode === 'auto' &&
                  ((mode === 'morning' && preferences.day) || (mode === 'night' && !preferences.day)));
              return (
                <button
                  key={mode}
                  type="button"
                  aria-label={text}
                  title={text}
                  aria-pressed={activeMode}
                  onClick={() => setLightMode(mode)}
                  style={{
                    display: 'grid',
                    placeItems: 'center',
                    background: activeMode
                      ? mode === 'morning'
                        ? 'rgba(69, 93, 45, 0.16)'
                        : mode === 'golden'
                          ? 'rgba(235, 203, 139, 0.22)'
                          : 'rgba(166, 192, 132, 0.2)'
                      : 'transparent',
                    color: activeMode
                      ? mode === 'morning'
                        ? '#455d2d'
                        : mode === 'golden'
                          ? '#ebcb8b'
                          : '#eceff4'
                      : lightTone
                        ? 'rgba(88, 77, 67, 0.72)'
                        : 'rgba(216, 222, 233, 0.62)',
                  }}
                >
                  {icon}
                </button>
              );
            })}
          </fieldset>
        </div>
        <fieldset
          className="journey-glass journey-compass"
          style={{ pointerEvents: 'auto', flexShrink: 0 }}
          aria-label={t('outback.camera.group', 'Pan camera')}
        >
          <button
            style={{ gridArea: '1 / 2' }}
            aria-label={t('outback.camera.up', 'Pan up')}
            onClick={() => move({ dx: 0, dy: -step })}
          >
            <ChevronUpIcon size={15} />
          </button>
          <button
            style={{ gridArea: '2 / 1' }}
            aria-label={t('outback.camera.left', 'Pan left')}
            onClick={() => move({ dx: -step, dy: 0 })}
          >
            <ChevronLeftIcon size={15} />
          </button>
          <button
            style={{ gridArea: '2 / 3' }}
            aria-label={t('outback.camera.right', 'Pan right')}
            onClick={() => move({ dx: step, dy: 0 })}
          >
            <ChevronRightIcon size={15} />
          </button>
          <button
            style={{ gridArea: '3 / 2' }}
            aria-label={t('outback.camera.down', 'Pan down')}
            onClick={() => move({ dx: 0, dy: step })}
          >
            <ChevronDownIcon size={15} />
          </button>
          <button
            style={{ gridArea: '2 / 2' }}
            ref={compass}
            aria-label={t('outback.camera.options', 'Camera options')}
            aria-expanded={options}
            onClick={() => setOptions((open) => !open)}
          >
            <svg width="26" height="26" viewBox="-22 -22 44 44" aria-hidden="true">
              <circle
                r="19"
                stroke={lightTone ? 'rgba(152, 134, 118, 0.45)' : 'rgba(236, 239, 244, 0.22)'}
                strokeWidth="1.25"
                fill="none"
              />
              <g transform={'rotate(' + (-pose.angle * 180) / Math.PI + ')'}>
                <path d="M0 -13L4 0H-4Z" fill={lightTone ? '#94432d' : '#ebcb8b'} />
                <path d="M0 13L4 0H-4Z" fill={lightTone ? 'rgba(53, 45, 38, 0.42)' : 'rgba(216, 222, 233, 0.45)'} />
              </g>
            </svg>
          </button>
        </fieldset>
        {options && (
          <div
            ref={strip}
            role="group"
            aria-label={t('outback.camera.options', 'Camera options')}
            className="journey-glass journey-capsule"
            style={{
              position: 'absolute',
              bottom: 102,
              right: 0,
              pointerEvents: 'auto',
              fontSize: 12.5,
              fontWeight: 500,
              width: 'max-content',
              maxWidth: 'calc(100vw - 24px)',
            }}
          >
            <button
              className="px-3"
              onClick={() => {
                move('reset');
                setOptions(false);
                compass.current?.focus();
              }}
            >
              {t('outback.camera.focus', 'Focus')}
            </button>
            <button className="px-3" onClick={() => move('right')}>
              <span aria-hidden="true">↻ </span>
              {t('outback.camera.rotateRight', 'Rotate right')}
            </button>
            <button className="px-3" onClick={() => move('left')}>
              <span aria-hidden="true">↺ </span>
              {t('outback.camera.rotateLeft', 'Rotate left')}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
