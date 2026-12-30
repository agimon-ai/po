import dayBottomLeft from './assets/day-bottom-left.webp?url';
import dayGrain from './assets/day-grain.webp?url';
import dayRight from './assets/day-right.webp?url';
import dayTopLeft from './assets/day-top-left.webp?url';
import nightBottomLeft from './assets/night-bottom-left.webp?url';
import nightGrain from './assets/night-grain.webp?url';
import nightRight from './assets/night-right.webp?url';
import nightTopLeft from './assets/night-top-left.webp?url';

export { INK_ART, inkLayout } from './inkGeometry';

export const INK = {
  day: { grain: dayGrain, right: dayRight, topLeft: dayTopLeft, bottomLeft: dayBottomLeft },
  night: { grain: nightGrain, right: nightRight, topLeft: nightTopLeft, bottomLeft: nightBottomLeft },
} as const;
