import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';

import type { DesktopInput } from '../../schemas/fastComputerUse';

type Screen = ComputerControlScreen;
type Element = Screen['elements'][number];
export const rootOf = (ref: string): string => ref.split(/[.@]/u)[0]!;

/** Prefer the reported front window. Avoid background chat when focus is unknown. */
export function workWindow(screen: Screen, own: ReadonlySet<string>): string | undefined {
  const windows = screen.elements.filter((node) => node.role === 'AXWindow');
  return (windows.find((node) => node.front) ?? windows.find((node) => !own.has(rootOf(node.ref))) ?? windows[0])?.ref;
}

/** The press that finally buys, sends, posts or deletes. Everything before it needs no question. */
export function finalStep(node: Element): boolean {
  return (
    /^(?:AX)?(?:Button|Link|MenuItem)$/u.test(node.role ?? '') &&
    /^(?:buy(?: it)? now|pay(?: now| securely| with .+| [^a-z]*[\d.,]+)?|place (?:your |my |the )?order|(?:complete|confirm|submit) (?:your |my |the )?(?:order|purchase|payment|booking)|send(?: message| email| now)?|post|publish|delete(?: .+)?)$/iu.test(
      (node.label ?? '').trim(),
    )
  );
}

/** Steps that only show something else. Unfinished words and the Live model's words allow nothing more. */
export function onlyShows(kind: string, node: Element): boolean {
  if (kind === 'scroll' || kind === 'scroll_to') return true;
  if (kind !== 'press' || finalStep(node)) return false;
  return (
    !/(?:CheckBox|Switch|RadioButton|Slider|Incrementor)$/u.test(node.role ?? '') &&
    !/\b(?:accept|add|allow|approve|archive|book|buy|call|cancel|clear|close|confirm|create|decline|delete|deny|disable|disconnect|enable|erase|end|install|leave|log ?out|mute|new|pay|post|publish|quit|record|reject|remove|reply|reset|restart|revoke|run|save|send|share|sign ?out|start|stop|submit|turn (?:on|off)|uninstall|update|upload)\b/iu.test(
      node.label ?? '',
    )
  );
}

/** Steps that put text into a field. */
export const kindWrites = (kind: string): boolean => kind === 'set_value' || kind === 'type';

/** The name of the window it is in. */
export const windowOf = (node: Element | undefined, screen: Screen): string =>
  (node &&
    screen.elements.find((other) => other.role === 'AXWindow' && rootOf(other.ref) === rootOf(node.ref))?.label) ??
  '';

/** What a control reports about itself now. Many report nothing, which is not the same as off. */
export const statesOf = (node?: Element): string =>
  node
    ? (['expanded', 'selected', 'checked'] as const)
        .flatMap((key) => (typeof node[key] === 'boolean' ? [key + '=' + String(node[key])] : []))
        .join(' ')
    : '';

/** The action in words, complete enough to tell two of them apart. What was meant for a password field is left out. */
export function deed(input: DesktopInput, node?: Element): string {
  const { kind } = input;
  if (kind === 'launch') return 'launch ' + JSON.stringify(input.app ?? '');
  if (!node) return kind + ' on a ref that is not listed';
  const quote = (text: string | undefined) => (node.secure ? '(hidden)' : JSON.stringify(text ?? ''));
  const name = (node.role ?? '').replace(/^AX/u, '') + ' ' + JSON.stringify(node.label?.trim() ?? '');
  if (kind === 'set_value' || kind === 'type') return kind + ' ' + name + ': ' + quote(input.text);
  if (kind === 'key_press')
    return kind + ' ' + (input.key ?? 'Enter') + ' in ' + name + ' holding ' + quote(node.value);
  if (kind === 'scroll') return [kind, input.direction ?? 'down', input.amount ?? 'page', 'in', name].join(' ');
  if (kind === 'perform') return kind + ' ' + (input.action ?? '') + ' on ' + name;
  return kind + ' ' + name;
}
