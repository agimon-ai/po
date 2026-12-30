import type { ComputerControlScreen as Screen } from '@agimon-ai/po-core/liveDesktop';
import { fingerprint } from '@agimon-ai/po-reconcile';

import { rootOf } from './hands';
import { fieldPath } from './screenWatch';

type Node = Screen['elements'][number];
type Action = Readonly<Record<string, unknown>>;
type Suggestion = { tool: 'look' | 'checkpoint' | 'act'; when: string; kind?: string; ref?: string; key?: string };
const inspect = (when: string): Suggestion => ({ tool: 'look', when });
const searchField = (node: Node) =>
  node.role === 'AXSearchField' ||
  (node.role === 'AXTextField' && /\b(?:search|find|filter|query)\b/iu.test(node.label ?? ''));
const searchButton = (node: Node) =>
  node.role === 'AXButton' &&
  /^(?:search|find|filter|apply filters)$/iu.test(node.label?.trim() ?? '') &&
  offers(node, 'press');
const blocked: Suggestion = {
  tool: 'checkpoint',
  when: 'If still unresolved, report what is missing.',
};
const offers = (node: Node, kind: string) => node.enabled === true && !node.secure && node.actions?.includes(kind);
const writing = (kind: unknown) => kind === 'set_value' || kind === 'type';
const path = (node: Node) => node.ref.split('@', 1)[0]!;
const parent = (node: Node) => path(node).split('.').slice(0, -1).join('.');
const globalField = (node: Node) =>
  /^(?:address (?:and search )?bar|address and search|url bar|location bar)$/iu.test(node.label?.trim() ?? '');
const switchesView = (screen: Screen, node: Node) =>
  globalField(node) ||
  /^(?:AX)?Tab$/u.test(node.role ?? '') ||
  /^new (?:tab|window)$/iu.test(node.label?.trim() ?? '') ||
  screen.elements.some((n) => n.role === 'AXTabGroup' && path(node).startsWith(path(n) + '.'));

export function controlTarget(screen: Screen, node?: Node, app?: unknown) {
  return fingerprint([
    screen.runId,
    screen.targetGeneration,
    screen.bundleId,
    screen.windowTitle,
    node && fieldPath(node.ref),
    node?.ref.split('@')[1],
    node?.role,
    node?.label,
    app,
  ]);
}

/** A hint is not an action. Rebuild it on each observation using only refs shown to this decision. */
export class NextActions {
  #last?: { kind: string; outcome: string };
  #field?: { target: string; expected?: string };

  reset() {
    this.#field = undefined;
    this.#last = undefined;
  }

  #source(screen: Screen) {
    const field = this.#field;
    if (!field) return undefined;
    const matches = screen.elements.filter((n) => !n.secure && controlTarget(screen, n) === field.target);
    return matches.length === 1 ? matches[0] : undefined;
  }

  record(kind: string, outcome: string) {
    this.#last = { kind, outcome };
  }

  sent(
    screen: Screen,
    action: Action,
    target: string,
    expected: string | undefined,
    outcome: 'sent' | 'unknown' | 'already satisfied',
  ) {
    const kind = String(action.kind);
    this.record(kind, outcome);
    const node = screen.elements.find((n) => n.ref === action.elementRef);
    if (node && writing(kind)) this.#field = { target, expected };
    else if (node && kind === 'focus' && this.#field?.target !== target) this.#field = { target };
    else if (kind !== 'focus' && kind !== 'scroll' && kind !== 'scroll_to') this.#field = undefined;
  }

  result(screen: Screen, aliases: ReadonlyMap<string, string>) {
    const last = this.#last;
    const result = (...nextActions: Suggestion[]) => ({ ...last, nextActions });
    if (!last) return undefined;
    if (last.outcome === 'not sent')
      return result(inspect('Check the obstacle and get fresh controls before acting.'), blocked);
    if (last.kind === 'look' && last.outcome === 'no matches')
      return result(inspect('Broaden the filter here. An empty filtered view is not proof of absence.'), blocked);
    const field = this.#field;
    if (!field) {
      switch (last.kind) {
        case 'key_press':
          return result(
            inspect('Check the intended result or validation. A sent key alone confirms neither.'),
            blocked,
          );
        case 'look':
          return result(inspect('Compare the matches with the requested target before acting.'), blocked);
        case 'scroll':
        case 'scroll_to':
          return result(inspect('Check whether anything new came into view.'), blocked);
        case 'launch':
          return result(inspect('Confirm the requested window is in front before using its controls.'), blocked);
        case 'checkpoint':
          return result(inspect('Continue the same task from the latest direction.'), blocked);
        default:
          return result(inspect('Check the affected control and its result before the next step.'), blocked);
      }
    }
    const refs = new Map([...aliases].map(([alias, ref]) => [ref, alias]));
    const node = this.#source(screen);
    if (
      !node ||
      !refs.has(node.ref) ||
      !node.enabled ||
      (field.expected && (node.value === undefined || fingerprint([node.value]) !== field.expected))
    )
      return result(inspect('Verify the intended field and value. Preserve other edits.'), blocked);
    const next = [
      inspect('Check for live results or validation first. Match the input to the field label, not just the goal.'),
    ];
    const ref = refs.get(node.ref)!;
    if (!field.expected && !node.value && offers(node, 'set_value'))
      next.push({ tool: 'act', kind: 'set_value', ref, when: 'Fill this field only with a requested value.' });
    if (node.value && node.focused === false && offers(node, 'focus'))
      next.push({
        tool: 'act',
        kind: 'focus',
        ref,
        when: 'If input still needs confirmation, focus it and check again.',
      });
    const search = searchField(node);
    if (node.value && search && node.focused === true && offers(node, 'key_press'))
      next.push({
        tool: 'act',
        kind: 'key_press',
        key: 'Enter',
        ref,
        when: 'Only if no live result and this field needs a search submission.',
      });
    if (!globalField(node) && field.expected && parent(node)) {
      for (const other of screen.elements) {
        const alias = refs.get(other.ref);
        if (
          !alias ||
          other === node ||
          rootOf(other.ref) !== rootOf(node.ref) ||
          parent(node) !== parent(other) ||
          switchesView(screen, other)
        )
          continue;
        if (
          other.value === '' &&
          /^(?:AX)?(?:TextField|SearchField|TextArea)$/u.test(other.role ?? '') &&
          offers(other, 'set_value')
        )
          next.push({
            tool: 'act',
            kind: 'set_value',
            ref: alias,
            when: 'If another requested field belongs to this form, fill it before submitting.',
          });
        else if (search && node.value && searchButton(other))
          next.push({
            tool: 'act',
            kind: 'press',
            ref: alias,
            when: 'Only if this applies the current input and no result appeared.',
          });
        if (next.length >= 5) break;
      }
    }
    return result(...next, blocked);
  }
}
