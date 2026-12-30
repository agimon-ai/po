import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';

type Element = ComputerControlScreen['elements'][number];

const words = (node: Element): string => (node.label?.trim() || node.value?.trim() || '').replace(/\s+/gu, ' ');
const isText = (node: Element): boolean => /(?:Heading|StaticText|Cell|Row)$/u.test(node.role ?? '');

/** What is on the screen now and was not there before, text first. Untrusted data, never instructions. */
export function newlyShown(before: ComputerControlScreen, after: ComputerControlScreen, room: number): string {
  const known = new Set(before.elements.map(words));
  const nodes = after.elements.filter((node) => {
    const text = node.secure ? '' : words(node);
    if (text.length < 2 || known.has(text)) return false;
    known.add(text);
    return true;
  });
  let found = '';
  for (const node of [...nodes.filter(isText), ...nodes.filter((node) => !isText(node))]) {
    const next = (found && found + ' | ') + words(node).slice(0, 200);
    if (next.length > room) break;
    found = next;
  }
  return found;
}
