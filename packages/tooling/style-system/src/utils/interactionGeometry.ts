/// <reference lib="dom" />
import type { Locator, Page } from 'playwright';
import { sha256Hex } from './portable';
import { roles } from './interactionPlan';

export interface Geometry {
  elementRef: string;
  selector: string;
  part?: string;
  role: string;
  accessibleName: string;
  bbox: [number, number, number, number];
  tokens: Record<string, string>;
  overflowClipped: boolean;
  focusVisible: boolean;
  ariaState: Record<string, string>;
  minHitTargetPx: number;
  undersized: boolean;
  activeAnimations: number;
  layoutShiftScore: number;
}
// Runs in Chromium. Keep DOM access outside the Node-only TS build.
function describeElement(el: HTMLElement | SVGElement, crop?: string) {
  const document = el.ownerDocument;
  const { CSS } = document.defaultView!;
  const bounds = crop
    ? document.querySelector(crop)!.getBoundingClientRect()
    : { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const box = el.getBoundingClientRect(),
    style = getComputedStyle(el);
  const path = [];
  let overflowClipped =
    box.left < bounds.left ||
    box.top < bounds.top ||
    box.right > bounds.left + bounds.width ||
    box.bottom > bounds.top + bounds.height ||
    (el.scrollWidth > el.clientWidth && style.overflowX !== 'visible') ||
    (el.scrollHeight > el.clientHeight && style.overflowY !== 'visible');
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (node !== el) {
      const parent = node.getBoundingClientRect(),
        css = getComputedStyle(node);
      if (
        (css.overflowX !== 'visible' && (parent.left > box.left || parent.right < box.right)) ||
        (css.overflowY !== 'visible' && (parent.top > box.top || parent.bottom < box.bottom))
      )
        overflowClipped = true;
    }
    if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
      path.unshift('#' + CSS.escape(node.id));
      break;
    }
    path.unshift(
      node.localName +
        ':nth-child(' +
        (node.parentElement ? [...node.parentElement.children].indexOf(node) + 1 : 1) +
        ')',
    );
  }
  const selector = path.join('>');
  const input = el as HTMLInputElement;
  const role =
    el.getAttribute('role') ||
    {
      button: 'button',
      textarea: 'textbox',
      a: 'link',
      select: 'combobox',
      input: input.type === 'checkbox' ? 'checkbox' : ['submit', 'button'].includes(input.type) ? 'button' : 'textbox',
    }[el.localName] ||
    el.localName;
  const accessibleName =
    el
      .getAttribute('aria-labelledby')
      ?.split(' ')
      .map((id) => document.getElementById(id)?.textContent)
      .join(' ') ||
    el.getAttribute('aria-label') ||
    input.labels?.[0]?.innerText ||
    input.innerText ||
    input.title ||
    '';
  const x = Math.max(0, Math.min(1, (box.x - bounds.left) / bounds.width)),
    y = Math.max(0, Math.min(1, (box.y - bounds.top) / bounds.height));
  return {
    selector,
    role,
    part: el.getAttribute('part') || undefined,
    accessibleName: accessibleName.trim().slice(0, 120),
    bbox: [
      x,
      y,
      Math.max(0, Math.min(1 - x, (box.right - bounds.left) / bounds.width - x)),
      Math.max(0, Math.min(1 - y, (box.bottom - bounds.top) / bounds.height - y)),
    ],
    tokens: Object.fromEntries(
      (
        [
          'color',
          'backgroundColor',
          'fontSize',
          'fontFamily',
          'borderRadius',
          'opacity',
          'outline',
          'transform',
        ] as const
      ).map((key) => [key, style[key].slice(0, 120)]),
    ),
    overflowClipped,
    focusVisible: el.matches(':focus-visible'),
    minHitTargetPx: Math.min(box.width, box.height),
    activeAnimations: el.getAnimations({ subtree: true }).filter((a) => a.playState !== 'finished').length,
    ariaState: Object.fromEntries(
      [...el.attributes]
        .filter((a) => /^aria-(checked|selected|pressed|expanded|disabled|hidden|invalid|current|busy)$/.test(a.name))
        .map((a) => [a.name, a.value.slice(0, 40)]),
    ),
  };
}

export async function geometry(
  locator: Locator,
  previous: Geometry[],
  touch: boolean,
  redact: (text: string) => string,
  crop?: string,
): Promise<Geometry> {
  const data = (await locator.evaluate(describeElement, crop)) as Geometry;
  const clean = JSON.parse(
    JSON.stringify(data, (_, value) => (typeof value === 'string' ? redact(value) : value)),
  ) as Geometry;
  const elementRef = (await sha256Hex(JSON.stringify([data.selector, data.role, data.accessibleName]))).slice(0, 24);
  const old = previous.find((element) => element.elementRef === elementRef);
  const [x, y, w, h] = clean.bbox;
  return {
    ...clean,
    elementRef,
    undersized: clean.minHitTargetPx < (touch ? 44 : 24),
    layoutShiftScore: old ? Math.max(Math.abs(x - old.bbox[0]), Math.abs(y - old.bbox[1])) * w * h : 0,
  };
}
export function controls(page: Page, crop?: string) {
  const candidates = roles
    .map((role) => page.getByRole(role))
    .reduce((a, b) => a.or(b))
    .filter({ visible: true });
  return scoped(candidates, page, crop);
}
export function scoped(target: Locator, page: Page, crop?: string) {
  if (!crop) return target;
  const root = page.locator('css=' + crop);
  return target.and(root.or(root.locator('*')));
}
