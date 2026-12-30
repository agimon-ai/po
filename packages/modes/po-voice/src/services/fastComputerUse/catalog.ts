import { desktopKeyTarget, type ComputerControlScreen, type RecordingBinding } from '@agimon-ai/po-core/liveDesktop';
import { fingerprint } from '@agimon-ai/po-reconcile';
import { Check } from 'typebox/value';

import { DesktopInput, type ActorAction } from '../../schemas/fastComputerUse';
import { deed, finalStep, onlyShows, windowOf } from './hands';

type Element = ComputerControlScreen['elements'][number];
type Action = Readonly<Record<string, unknown>>;
interface Policy {
  readonly review: boolean;
  /** Detached samples can narrow the evidence, never replace the review's native snapshot. */
  readonly reviewSnapshotId?: string;
  readonly blocked: (action: Action) => boolean;
  readonly allows: (input: DesktopInput, node: Element) => boolean;
  readonly recording?: RecordingBinding;
  /** Offer only steps that show something else. */
  readonly showOnly?: boolean;
  /** A control of the call this work runs in. */
  readonly ownCall?: (node: Element, screen: ComputerControlScreen) => boolean;
}
type Operation = { readonly identity: string; readonly description: string; readonly needsConfirmation: boolean } & (
  | { readonly kind: 'desktop'; readonly input: DesktopInput; readonly action: Action }
  | { readonly kind: 'recording-request'; readonly binding: RecordingBinding }
);
export type BoundOperation = Operation & {
  readonly call: string;
  readonly expect: string;
  readonly region?: readonly string[];
};
type Arguments = Omit<ActorAction, 'kind' | 'elementRef' | 'expect' | 'region'>;
export interface CatalogEntry {
  readonly key: string;
  readonly description: string;
  readonly bind: (args: Arguments) => Operation | undefined;
}

export function actionOf(input: DesktopInput, snapshotId: string): Action {
  if (input.kind === 'launch') return Object.freeze({ kind: 'launch', app: input.app ?? '' });
  const base = { kind: input.kind, snapshotId, elementRef: input.ref ?? '' };
  switch (input.kind) {
    case 'key_press':
      return Object.freeze({ ...base, key: input.key ?? 'Enter', text: input.text ?? '' });
    case 'type':
      return Object.freeze({ ...base, text: input.text ?? '' });
    case 'select':
    case 'set_value':
      return Object.freeze({ ...base, value: input.text ?? '' });
    case 'scroll':
      return Object.freeze({ ...base, direction: input.direction ?? 'down', amount: input.amount ?? 'page' });
    case 'perform':
      return Object.freeze({ ...base, action: input.action ?? '' });
    default:
      return Object.freeze(base);
  }
}

/** Whether launching this app goes to one that is already open. */
export const isOpen = (screen: ComputerControlScreen, app: string): boolean =>
  !!screen.openApps?.some((name) => name.toLowerCase() === app.trim().toLowerCase());

const permission = ' (requires confirmation)';

/** Only the key and description cross the model boundary. Finite choices bind at observation time. */
export function createCatalog(
  screen: ComputerControlScreen,
  aliases: ReadonlyMap<string, string>,
  { review, reviewSnapshotId, blocked, allows, recording, showOnly, ownCall }: Policy,
): readonly CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  function add(key: string, hint: string, bind: CatalogEntry['bind']) {
    entries.push(Object.freeze({ key, description: key + hint, bind }));
  }
  if (recording?.id.trim() && !showOnly) {
    const binding = Object.freeze(recording);
    const operation = Object.freeze({
      kind: 'recording-request' as const,
      binding,
      identity: fingerprint({ recording: binding.id }),
      description: 'Request recording',
      needsConfirmation: false,
    });
    add('request_recording', ' (no value)', (args) => (Object.keys(args).length === 0 ? operation : undefined));
  }
  if (!review) return Object.freeze(entries);
  const { snapshotId } = screen;
  const windows = {
    snapshotId,
    elements: screen.elements
      .filter((node) => node.role === 'AXWindow' && !node.secure)
      .map(({ ref, label, role }) => ({ ref, label, role })),
  };
  function desktop(input: DesktopInput, node?: Element): Operation | undefined {
    Object.freeze(input);
    const action = actionOf(input, reviewSnapshotId ?? snapshotId);
    if (blocked(action)) return;
    const enter =
      input.kind === 'key_press' &&
      input.key === 'Enter' &&
      node?.role === 'AXTextArea' &&
      !/search|address|url|find/iu.test(node.label ?? '');
    const needsConfirmation = !!node && (finalStep(node) || enter) && !allows(input, node);
    const title = windowOf(node, windows);
    const description =
      deed(input.kind === 'perform' ? { ...input, action: input.action?.slice(2) } : input, node) +
      (input.kind === 'select' ? ': ' + JSON.stringify(input.text) : '') +
      (title ? ' in ' + JSON.stringify(title) : '') +
      (needsConfirmation ? permission : '');
    return Object.freeze({
      kind: 'desktop',
      input,
      action,
      identity: fingerprint(action),
      needsConfirmation,
      description,
    });
  }
  // Going to an app that is already open only shows it, so words that are still being said may ask for that too.
  const openApps = screen.openApps ?? [];
  const open = openApps.length ? 'open now: ' + openApps.map((name) => JSON.stringify(name)).join(', ') : '';
  if (!showOnly || open)
    add('launch', ' app: ' + (showOnly ? open : ['app name or bundle ID', open].filter(Boolean).join('; ')), (args) => {
      const { app } = args;
      return Object.keys(args).length === 1 &&
        app &&
        (!showOnly || isOpen(screen, app)) &&
        app.length <= 256 &&
        app === app.trim() &&
        !/[/:\\\p{Cc}]/u.test(app) &&
        !app.startsWith('-')
        ? desktop({ kind: 'launch', app })
        : undefined;
    });
  const target = desktopKeyTarget(screen);
  const nodes = new Map<string, Element | undefined>();
  for (const node of screen.elements) nodes.set(node.ref, nodes.has(node.ref) ? undefined : node);
  for (const [short, ref] of aliases) {
    const source = nodes.get(ref);
    if (!snapshotId.trim() || !short.trim() || !ref.trim() || !source?.enabled || source.secure) continue;
    if (ownCall?.(source, screen)) continue;
    const node = Object.freeze({
      ...source,
      actions: Object.freeze([...(source.actions ?? [])]),
      nativeActions: Object.freeze([...(source.nativeActions ?? [])]),
    });
    for (const kind of new Set(node.actions)) {
      if (!Check(DesktopInput.properties.kind, kind) || kind === 'launch') continue;
      if (showOnly && !onlyShows(kind, node)) continue;
      const key = kind + ':' + short;
      const base = { kind, ref };
      if (kind === 'set_value' || kind === 'type' || kind === 'select') {
        if (kind !== 'select' && (typeof node.value !== 'string' || node.value.length >= 2048)) continue;
        // Only an empty field takes typed text, so where the whole value can be set, that does the same. Chrome shows
        // text that was typed into its address bar, but Enter then does nothing.
        if (kind === 'type' && (node.focused !== true || node.value !== '' || node.actions.includes('set_value')))
          continue;
        add(
          key,
          (kind === 'type' ? ' text:' : ' value:') + ' under 2048 characters' + (finalStep(node) ? permission : ''),
          (args) => {
            const text = kind === 'type' ? args.text : args.value;
            return Object.keys(args).length === 1 && text && text.length < 2048 && !text.includes('{{')
              ? desktop({ ...base, text }, node)
              : undefined;
          },
        );
        continue;
      }
      const choices = new Map<string, Operation>();
      const hints: string[] = [];
      function offer(args: Arguments, input: DesktopInput) {
        const operation = desktop(input, node);
        if (!operation) return;
        choices.set(fingerprint(args), operation);
        const label = Object.values(args).join(' ');
        hints.push((label || 'no arguments') + (operation.needsConfirmation ? permission : ''));
      }
      if (kind === 'key_press') {
        if (target?.elementRef !== ref || target.text === undefined) continue;
        for (const key of ['Enter', 'Tab', 'Escape']) offer({ key }, { ...base, key, text: target.text });
      } else if (kind === 'scroll') {
        for (const direction of ['up', 'down', 'left', 'right'])
          for (const amount of ['line', 'page']) offer({ direction, amount }, { ...base, direction, amount });
      } else if (kind === 'perform') {
        for (const action of new Set(node.nativeActions)) {
          if (!/^AX[A-Za-z]{1,62}$/u.test(action)) continue;
          offer({ action }, { ...base, action });
        }
      } else offer({}, base);
      if (choices.size)
        add(
          key,
          (kind === 'key_press'
            ? ' key: '
            : kind === 'scroll'
              ? ' direction amount: '
              : kind === 'perform'
                ? ' action: '
                : ' ') + hints.join(' | '),
          (args) => choices.get(fingerprint(args)),
        );
    }
  }
  return Object.freeze(entries);
}

export function bindAction(catalog: readonly CatalogEntry[], action: ActorAction): BoundOperation | 'action' | 'value' {
  const { kind, elementRef, expect, region, ...args } = action;
  if (kind.includes(':')) return 'action';
  const key = elementRef === undefined ? kind : kind + ':' + elementRef;
  const entry = catalog.find((candidate) => candidate.key === key);
  if (!entry) return 'action';
  const bound = entry.bind(args);
  if (!bound) return 'value';
  return Object.freeze({
    ...bound,
    call: JSON.stringify({ kind, elementRef, ...args, expect, region }),
    expect,
    description: bound.description + '; expect: ' + JSON.stringify(expect),
  });
}
