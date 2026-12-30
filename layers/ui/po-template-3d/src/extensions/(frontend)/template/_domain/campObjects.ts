export function campRandom(key: string) {
  let seed = 17;
  for (const char of key) seed = (seed * 131 + char.charCodeAt(0)) % 2147483647;
  if (!seed) seed = 1;
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

// A component's appearance is independent of both its coordinates and draw order.
// Only these normalized values go into tab storage, never vertices or bounds.
interface Appearance {
  form: number;
  tone: number;
  height: number;
  turn: number;
  detail: number;
}
export type Scenery = Record<string, Appearance>;
export type CampObject = { x: number; z: number; w: number; d: number; props: Appearance };

type Kind = 'tent' | 'gear' | 'tree' | 'log' | 'rock' | 'bush' | 'scrub' | 'grass' | 'flowers';

function hydrate(value: unknown): Appearance | undefined {
  if (!value || typeof value !== 'object') return;
  const { form, tone, height, turn, detail } = value as Appearance;
  if ([form, tone, height, turn, detail].every((n) => Number.isFinite(n) && n >= 0 && n < 1))
    return { form, tone, height, turn, detail };
  return undefined;
}

export function campObjects(key: string, saved?: Scenery) {
  const scenery: Scenery = {};
  function components(kind: Kind, sites: Omit<CampObject, 'props'>[]): CampObject[] {
    return sites.map((site, index) => {
      const id = kind + ':' + index;
      let props = hydrate(saved?.[id]);
      if (!props) {
        const random = campRandom(key + ':' + id + ':appearance');
        props = { form: random(), tone: random(), height: random(), turn: random(), detail: random() };
      }
      scenery[id] = props;
      return { ...site, props };
    });
  }
  return { scenery, components };
}

export function detailRandom({ props }: CampObject) {
  return campRandom('detail:' + Math.floor(props.detail * 0x100000000));
}
