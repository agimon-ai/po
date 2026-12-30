import { crewPortrait, type sessionsStore } from '@agimon-ai/po-web-dashboard';

import bushnight from '../_assets/bushnight.webp?url';
import gumlight from '../_assets/gumlight.webp?url';
import kira from '../_assets/kira.webp?url';
import moth from '../_assets/moth.webp?url';
import po from '../_assets/po.webp?url';
import tuck from '../_assets/tuck.webp?url';
import vex from '../_assets/vex.webp?url';
import { species } from '../_views/crewMesh';

const portraits = new Map([
  ['Po', po],
  ['Moth', moth],
  ['Tuck', tuck],
  ['Kira', kira],
  ['Vex', vex],
]);
export type SessionSummary = (typeof sessionsStore.state.byId)[string]['summary'];

// Keep profile identity and custom portraits separate from the camp's animated cast.
export function campCast(sessions: readonly Pick<SessionSummary, 'id' | 'profile' | 'name'>[]) {
  const cast = new Map<string, string>();
  const counts = new Map(species.map((name) => [name, 0]));
  function assign(id: string, name: string) {
    cast.set(id, name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const session of sessions) {
    const name = actorName(session);
    if (name !== 'portrait') assign(session.id, name);
  }
  // Sessions arrive in creation order, independent of camera, station and shortcuts.
  for (const { id } of sessions) {
    if (cast.has(id)) continue;
    const leastUsed = species.reduce((a, b) => (counts.get(a)! <= counts.get(b)! ? a : b));
    assign(id, leastUsed);
  }
  return cast;
}
export function actorName(session: Pick<SessionSummary, 'profile' | 'name'>) {
  const alias = (session.profile?.name ?? session.name).trim().toLowerCase();
  const { name } = crewPortrait(alias, 'face');
  if (name === 'Po' && alias !== 'po' && alias !== 'generalist') return 'portrait';
  return species.includes(name) ? name : 'portrait';
}

export function bundledPortrait(session: SessionSummary) {
  const alias = session.profile?.name ?? session.name;
  const name = actorName(session);
  return portraits.get(name) ?? portraits.get(alias) ?? crewPortrait(alias, 'face').src;
}

export function bundledScenery(dark: boolean) {
  return dark ? bushnight : gumlight;
}
