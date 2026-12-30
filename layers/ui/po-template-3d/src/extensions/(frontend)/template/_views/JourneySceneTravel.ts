import type { ReactNode } from 'react';

import { isSignatureCamp, stations, tile, type CampModel } from '../_domain/campPlacement';
import { assignFloor } from '../_domain/floor';
import { zoomRange } from '../_domain/pov';
import { species } from './crewMesh';
import { campHabitats, type HabitatKind } from './JourneySceneArt';
import { travelRoom, type Room, type StudioCamera } from './studioScene';

export interface SceneSession {
  id: string;
  location?: { model?: CampModel; site: string; x: number; z: number; slot: number; home: boolean; name: string };
  profile: string;
  assistant: string;
  title: string;
  label?: string;
  running: boolean;
  speaking?: boolean;
  cue?: string;
  approvals?: number;
  feedback?: number;
  portrait?: ReactNode;
  hasProfile?: boolean;
}
export interface SceneLayout {
  sessions: readonly SceneSession[];
  selected: SceneSession | null;
  width: number;
  height: number;
  compact: boolean;
  chatSize: number;
  dockHeight: number;
  overviewInsetLeft?: number;
}
export interface Floor {
  desks: (string | null)[];
  visitor?: string;
  side: number;
}

export function seat(ids: string[], selected?: string, previous?: Floor): Floor {
  const { desks, overflow } = assignFloor(ids, previous?.desks ?? [], []);
  const visitor = selected && overflow.includes(selected) ? selected : undefined;
  const side = previous?.side ?? 1;
  return {
    desks,
    visitor: visitor ?? previous?.visitor,
    side: visitor && visitor !== previous?.visitor ? -side : side,
  };
}

// Keep world coordinates stable across viewport, selection and roster changes.
export function frame(
  journey: SceneLayout,
  floor: Floor,
  camera: StudioCamera & { panX?: number; panY?: number },
  signals?: readonly { from: string; to: string }[],
) {
  const { sessions, selected, width, height, compact, chatSize, dockHeight } = journey;
  const hasWorld = sessions.some((s) => s.location);
  const ids = (() => {
    if (!hasWorld) return [...floor.desks];
    // Group world sessions contiguously by camp site (preserving first-seen order) so each camp renders once with exact crew slice bounds.
    const bySite = new Map<string, string[]>();
    const order: string[] = [];
    for (const s of sessions) {
      const site = s.location?.site ?? 'default';
      let bucket = bySite.get(site);
      if (!bucket) {
        bucket = [];
        bySite.set(site, bucket);
        order.push(site);
      }
      bucket.push(s.id);
    }
    return order.flatMap((site) => bySite.get(site)!);
  })();
  if (selected && !ids.includes(selected.id)) ids.push(selected.id);
  const occupants = ids.map((id) => sessions.find((s) => s.id === id));
  const coords = occupants.map((s, i) => {
    const place = s?.location?.model?.seats[s.location.slot];
    const [x, z] = place ? [place.x, place.z] : (stations[s?.location?.slot ?? i] ?? [floor.side * 1.85, 0]);
    return {
      x: x + (s?.location?.x ?? 0),
      z: z + (s?.location?.z ?? 0),
      fireX: s?.location?.x ?? 0,
      fireZ: s?.location?.z ?? 0,
      site: s?.location?.site ?? 'default',
      campRadius: s?.location?.model?.radius ?? 4.6,
    };
  });
  const usedHabitats = new Set<string>();
  const crew = occupants.map((s, i) => {
    const baseCoord = coords[i];
    let x = baseCoord.x;
    let y: number | undefined;
    let z = baseCoord.z;
    let habitat: HabitatKind | undefined;
    let faceX: number | undefined;
    let faceZ: number | undefined;
    const name = species.find((actor) => actor.toLowerCase() === s?.profile.toLowerCase());
    const resolvedName = s ? (name ?? (s.profile ? 'Portrait' : species[i % species.length])) : null;
    const attention = Boolean((s?.approvals ?? 0) + (s?.feedback ?? 0));
    const sleeping = Boolean(s && !s.running && !s.speaking && !attention && s.cue);
    let lookAt: { x: number; z: number; role: 'send' | 'receive' } | undefined;
    if (s && signals?.length) {
      for (let k = signals.length - 1; k >= 0; k--) {
        const sig = signals[k];
        if (sig.from === s.id || sig.to === s.id) {
          const otherId = sig.from === s.id ? sig.to : sig.from;
          const otherIdx = occupants.findIndex((o) => o?.id === otherId);
          if (otherIdx >= 0) {
            lookAt = { x: coords[otherIdx].x, z: coords[otherIdx].z, role: sig.from === s.id ? 'send' : 'receive' };
            break;
          }
        }
      }
    }
    // On wide viewports, let each species inhabit its natural Outback station in the flagship sanctuary (even while waving for approval!).
    if (
      !compact &&
      (s?.running || attention) &&
      !s?.speaking &&
      !lookAt &&
      resolvedName &&
      isSignatureCamp(baseCoord.site, baseCoord.campRadius)
    ) {
      const hab = campHabitats[resolvedName];
      const habKey = `${baseCoord.site}:${resolvedName}`;
      if (hab && !usedHabitats.has(habKey)) {
        usedHabitats.add(habKey);
        x = baseCoord.fireX + hab.x;
        y = hab.y;
        z = baseCoord.fireZ + hab.z;
        habitat = hab.kind;
        faceX = baseCoord.fireX + hab.faceX;
        faceZ = baseCoord.fireZ + hab.faceZ;
      }
    }
    return {
      id: s?.id,
      running: s?.running,
      speaking: s?.speaking,
      attention,
      sleeping,
      lookAt,
      habitat,
      faceX,
      faceZ,
      x,
      y,
      z,
      name: resolvedName,
    };
  });
  const focus = selected ? ids.indexOf(selected.id) : null;
  const w = width - (selected && !compact ? chatSize : 0);
  const h = height - dockHeight - 72 - (selected && compact ? chatSize : 0);
  // Circumscribe every orbit, including intermediate angles. Give desktop views generous
  // landscape breathing room so the full tent, Ghost Gum canopy, billabong, and escarpment
  // frame the camp cleanly instead of crowding the critters edge-to-edge.
  const home = selected?.location ?? sessions.find((s) => s.location?.home)?.location;
  const radius = Math.max(4.6, home?.model?.radius ?? 0);
  const breath = !compact && !selected ? 2.15 : !compact ? 1.12 : 1;
  const fit = Math.max(
    1,
    Math.min(
      w / (2 * radius * breath + 3),
      (w - 52) / (2 * radius * breath),
      (h - 52) / (radius * breath + (compact ? 3.4 : 4.8)),
    ),
  );
  const fires = occupants.flatMap((s, start) =>
    s?.location && s.location.site !== occupants[start - 1]?.location?.site
      ? [
          {
            model: s.location.model,
            site: s.location.site,
            name: s.location.name,
            x: s.location.x,
            z: s.location.z,
            start,
          },
        ]
      : [],
  );
  const { angle } = camera;
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  const overview = Math.max(0, Math.min(1, (1 - camera.zoom) / (1 - zoomRange.min)));
  const normal = fit * (selected ? 1 / 1.1 : 1);
  // Project entire tiles, including tree crowns, into the space between HUD, optional atlas sidebar, and dock.
  const wideLeft = selected && !compact ? chatSize : !compact ? (journey.overviewInsetLeft ?? 0) : 0;
  const wideW = Math.max(240, width - wideLeft);
  const xs = fires.length ? fires.map((f) => f.x * cos - f.z * sin) : [0];
  const ys = fires.length ? fires.map((f) => (f.x * sin + f.z * cos) * 0.5) : [0];
  const spanX = Math.max(...xs) - Math.min(...xs) + tile.x * Math.abs(cos) + tile.z * Math.abs(sin);
  const spanY = Math.max(...ys) - Math.min(...ys) + (tile.x * Math.abs(sin) + tile.z * Math.abs(cos)) * 0.5 + 8;
  const worldFit = Math.max(0.1, Math.min(normal * 0.45, (wideW - 56) / spanX, (h - 44) / spanY));
  const scale = overview
    ? normal * Math.pow(worldFit / normal, overview)
    : normal * (selected && !fires.length ? Math.min(1.1, camera.zoom) : camera.zoom);
  const spareX = Math.max(0, w / 2 - Math.max((radius + 1.5) * scale, radius * scale + 26));
  const spareY = Math.max(0, (h - 52 - scale * (radius + 3.4)) / 2);
  const actor = focus === null ? null : crew[focus];
  const cx = home?.x ?? 0,
    cz = home?.z ?? 0;
  const localX =
    -scale * (cx * cos - cz * sin) +
    (width - w) / 2 -
    (actor ? (((actor.x - cx) * cos - (actor.z - cz) * sin) * spareX) / (radius + 1.4) : 0);
  const localY =
    -scale * 0.5 * (cz * cos + cx * sin) +
    72 +
    (h - height) / 2 +
    (selected ? 1.4 : compact ? 1.03 : 0.78) * scale -
    (actor ? (((actor.z - cz) * cos + (actor.x - cx) * sin) * spareY) / (radius + 1.4) : 0);
  const wideX = wideLeft / 2 - (scale * (Math.min(...xs) + Math.max(...xs))) / 2;
  const wideY = 72 + (h - height) / 2 - scale * ((Math.min(...ys) + Math.max(...ys)) / 2 - 2);
  // At close range keep the selected character, not the fire, in frame.
  const close = actor && fires.length ? Math.min(1, Math.max(0, (camera.zoom - 1) * 1.5)) : 0;
  const focusX = actor ? (width - w) / 2 - scale * (actor.x * cos - actor.z * sin) : localX;
  const focusY = actor ? 72 + (h - height) / 2 + scale * (1 - 0.5 * (actor.z * cos + actor.x * sin)) : localY;
  const ox = localX + (wideX - localX) * overview + (focusX - localX) * close + (camera.panX ?? 0);
  const oy = localY + (wideY - localY) * overview + (focusY - localY) * close + (camera.panY ?? 0);
  const room: Room = {
    fires,
    homeSite: home?.site,
    width,
    height,
    angle,
    sin,
    cos,
    scale,
    ox,
    oy,
    crew,
    focus,
    hits: [],
    night: false,
  };
  return { room, occupants, normal, worldFit };
}

export function glide(from: Room, to: Room, elapsed: number): Room {
  const p = Math.min(1, elapsed / 280);
  const delta = to.angle - from.angle;
  const angle = from.angle + Math.atan2(Math.sin(delta), Math.cos(delta)) * p * p * (3 - 2 * p);
  // travelRoom projects the interpolated transform, including all hit targets.
  if (p === 1) return travelRoom(to, to, 0);
  return travelRoom(from, { ...to, angle, cos: Math.cos(angle), sin: Math.sin(angle) }, p);
}
