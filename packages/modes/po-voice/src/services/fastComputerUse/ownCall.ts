import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';

import { windowOf } from './hands';

type Element = ComputerControlScreen['elements'][number];
type Translate = (key: string, fallback: string) => string;

/** The name of a window of Po itself. */
export const PO_WINDOW = /^Po(?: (?:Test|Dev|Beta))?: /u;

const NAME = '\u0000';
/** The session whose message box this is, when it is one of Po, in whichever app it is open. */
export function draftOf(
  t: (key: string, fallback: string, vars?: Record<string, string>) => string,
  node: Element,
): string | undefined {
  const [before = '', after = ''] = t('webDashboard.session.composerForSession', 'Message in session: {name}', {
    name: NAME,
  }).split(NAME);
  const label = node.label?.trim() ?? '';
  const fits = label.length > before.length + after.length && label.startsWith(before) && label.endsWith(after);
  return (before || after) && fits ? label.slice(before.length, label.length - after.length).trim() : undefined;
}

const plain = (text: string | undefined): string => (text ?? '').trim().toLowerCase();

/**
 * Finds the controls in Po that move, mute or end the call Fast itself runs in, or turn Fast off. Pressing one ends
 * the work it was meant to help, so none is offered unless the person named it in this request.
 */
export function ownCall(t: Translate, said: string): (node: Element, screen: ComputerControlScreen) => boolean {
  const words = plain(said);
  const held = new Set(
    [
      t('voice.ui.moveLiveHere', 'move Live here'),
      t('voice.ui.moveDailyWorkHere', 'move daily work here'),
      t('voice.outback.moveOptions', 'Move voice here'),
      t('voice.ui.takeOver', 'Take over'),
      t('voice.ui.useDailyWork', 'use daily work'),
      t('voice.outback.daily', 'Daily Work'),
      t('voice.controls.mute', 'mute'),
      t('voice.controls.unmute', 'unmute'),
      t('voice.controls.muteAutonomous', 'mute autonomous voice microphone'),
      t('voice.controls.unmuteAutonomous', 'unmute autonomous voice microphone'),
      t('voice.ui.interrupt', 'interrupt'),
      t('voice.outback.end', 'End voice'),
      t('voice.outback.voice', 'Hands-free voice'),
      t('voice.fast.title', 'Fast computer use'),
    ]
      .map(plain)
      .filter((label) => !words.includes(label)),
  );
  // Too short to tell apart from ordinary words, so naming it never releases it.
  held.add(plain(t('voice.ui.end', 'end')));
  return (node, screen) => held.has(plain(node.label)) && PO_WINDOW.test(windowOf(node, screen));
}
