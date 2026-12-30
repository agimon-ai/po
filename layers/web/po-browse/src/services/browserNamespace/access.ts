import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

/** Whole-name reads across tool routes (camelCase) and live Playwright-style objects. */
const READ_MEMBERS: ReadonlySet<string> = new Set([
  'snapshot',
  'screenshot',
  'pages',
  'expect',
  'handoffStatus',
  'locator',
  'frameLocator',
  'filter',
  'first',
  'last',
  'nth',
  'and',
  'or',
  'describe',
  'context',
  'page',
  'frame',
  'mainFrame',
  'frames',
  'parentFrame',
  'childFrames',
  'name',
  'url',
  'title',
  'content',
  'count',
  'viewportSize',
  'boundingBox',
  'textContent',
  'innerText',
  'innerHTML',
  'inputValue',
  'ariaSnapshot',
  'all',
  'allTextContents',
  'allInnerTexts',
]);

/** Read prefixes: list*, get*, is*, wait*, inspect*, resolve*. */
const READ_PREFIX = /^(?:list|get|is|wait|inspect|resolve)(?:[A-Z]|$)/u;

/** The effect of one browser member path, judged by its final segment. Anything unrecognized writes. */
export function browserMemberEffect(memberPath: string): 'read' | 'write' {
  const member = memberPath.split('.').at(-1) ?? '';
  return READ_MEMBERS.has(member) || READ_PREFIX.test(member) ? 'read' : 'write';
}

/** Navigation, input, evaluation, launch and close write; snapshots, screenshots, lists and inspection read. */
export const BROWSER_ACCESS = {
  effect: 'write',
  resolve: (memberPath) => ({ effect: browserMemberEffect(memberPath) }),
} as const satisfies NonNullable<PoCodemodeNamespace['access']>;
