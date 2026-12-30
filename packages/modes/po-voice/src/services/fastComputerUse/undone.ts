import type { ComputerControlScreen as Screen } from '@agimon-ai/po-core/liveDesktop';

import { rootOf, statesOf } from './hands';
import { fieldPath } from './screenWatch';

type Node = Screen['elements'][number];
interface Effect {
  readonly step: number;
  /** The control it used, and the state of that control before. */
  readonly control?: string;
  readonly before: string;
  readonly appeared: ReadonlySet<string>;
  readonly vanished: ReadonlySet<string>;
}

/** Older steps no longer explain what is on the screen. */
const REMEMBERED = 24;
/** Clocks and counters change on their own, so two steps need not mirror each other exactly. */
const MOSTLY = 0.8;

const place = (node: Node) => rootOf(fieldPath(node.ref));
const nameOf = (node: Node) => JSON.stringify([place(node), node.role, node.label?.trim() ?? '']);
/** Only windows that both looks cover. A look at one window says nothing about the others. */
function facts(screen: Screen, places: ReadonlySet<string>): Set<string> {
  return new Set(
    screen.elements.flatMap((node) =>
      !node.secure && node.label?.trim() && places.has(place(node)) ? [nameOf(node) + ' ' + statesOf(node)] : [],
    ),
  );
}
const without = (all: ReadonlySet<string>, other: ReadonlySet<string>) =>
  new Set([...all].filter((fact) => !other.has(fact)));
const shared = (one: ReadonlySet<string>, other: ReadonlySet<string>) =>
  [...one].filter((fact) => other.has(fact)).length;

/** Notices when a step takes an earlier one back. It compares what the screen showed before and after, so it knows no
 * kinds of controls: a menu, a switch, a panel and a page all count the same. */
export class Undone {
  #effects: Effect[] = [];

  clear(): void {
    this.#effects = [];
  }

  /** Remembers what a step changed. Returns the latest earlier step that it took back. */
  settle(step: number, node: Node | undefined, before: Screen, after: Screen): number | undefined {
    const later = new Set(after.elements.map(place));
    const places = new Set(before.elements.map(place).filter((root) => later.has(root)));
    const [old, now] = [facts(before, places), facts(after, places)];
    const [appeared, vanished] = [without(now, old), without(old, now)];
    const size = appeared.size + vanished.size;
    const earlier = this.#effects.findLast((effect) => {
      const most = Math.max(size, effect.appeared.size + effect.vanished.size);
      return size > 0 && shared(effect.appeared, vanished) + shared(effect.vanished, appeared) >= most * MOSTLY;
    });
    this.#effects.push({ step, control: node && nameOf(node), before: statesOf(node), appeared, vanished });
    this.#effects.splice(0, this.#effects.length - REMEMBERED);
    return earlier?.step;
  }

  /** Controls that a step left in another state. Using one again takes that step back. */
  standing(screen: Screen, aliases: ReadonlyMap<string, string>) {
    const refs = new Map([...aliases].map(([alias, ref]) => [ref, alias]));
    const latest = new Map(this.#effects.map((effect) => [effect.control, effect]));
    return [...latest.values()].flatMap(({ step, control, before }) => {
      if (!control || !before) return [];
      const nodes = screen.elements.filter((node) => nameOf(node) === control);
      const element = nodes.length === 1 ? refs.get(nodes[0]!.ref) : undefined;
      const now = statesOf(nodes[0]);
      return element && now && now !== before ? [{ element, step, before, now }] : [];
    });
  }
}
