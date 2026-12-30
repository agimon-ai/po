import { useEffect, useState } from 'react';

import { useCampSignals } from '../_scene/useCampSignals';
import type { Room } from './studioScene';

interface Pulse {
  id: string;
  from: string;
  to: string;
  expires: number;
}
const lifetime = 2600;

function anchor(room: Room, id: string) {
  const hit = room.hits[room.crew.findIndex((actor) => actor.id === id)];
  return hit && { x: hit.x, y: hit.labelY - room.scale * 1.1 };
}

export function CampSignals({
  room,
  still,
  onActiveChange,
}: {
  room: Room;
  still: boolean;
  onActiveChange?: (signals: readonly { id: string; from: string; to: string }[]) => void;
}) {
  const [pulses, setPulses] = useState<Pulse[]>([]);
  useCampSignals(({ id, from, to }) => {
    if (document.hidden || from === to || !anchor(room, from) || !anchor(room, to)) return;
    const expires = performance.now() + lifetime;
    setPulses((current) => {
      if (current.some((p) => p.id === id)) return current;
      // A burst on one route should read as one connection, not a stack of flashes.
      return [...current.filter((p) => p.from !== from || p.to !== to).slice(-11), { id, from, to, expires }];
    });
  });
  const expiry = pulses[0]?.expires;
  useEffect(() => {
    if (expiry === undefined) return;
    const timer = setTimeout(
      () => setPulses((list) => list.filter((p) => p.expires > Math.max(expiry, performance.now()))),
      Math.max(0, expiry - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [expiry]);
  useEffect(() => {
    onActiveChange?.(pulses.map(({ id, from, to }) => ({ id, from, to })));
  }, [pulses, onActiveChange]);
  if (!pulses.length) return null;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={room.width}
      height={room.height}
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 6, overflow: 'hidden' }}
    >
      {pulses.map(({ id, from, to }) => {
        const a = anchor(room, from),
          b = anchor(room, to);
        if (!a || !b) return null;
        const dx = b.x - a.x,
          dy = b.y - a.y;
        const span = Math.max(1, Math.hypot(dx, dy));
        const rise = Math.min(room.height * 0.22, Math.max(28, span * 0.34));
        const cx = (a.x + b.x) / 2 - (dy / span) * rise * 0.48;
        const cy = (a.y + b.y) / 2 - rise * 0.72;
        const path = 'M ' + a.x + ' ' + a.y + ' Q ' + cx + ' ' + cy + ' ' + b.x + ' ' + b.y;
        // Handoffs are expressed physically by the 3D characters turning and gesturing to each other
        // rather than drawing wireframe lines across the scene.
        return (
          <g key={id} data-camp-signal="" fill="none">
            <path d={path} stroke="none">
              {!still && <animate attributeName="stroke-dashoffset" from="0.08" to="-1" dur="1.1s" repeatCount="2" />}
            </path>
          </g>
        );
      })}
    </svg>
  );
}
