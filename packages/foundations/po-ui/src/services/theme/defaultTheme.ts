import type { Path } from 'effect';

export const DEFAULT_THEME_NAME = 'po-dark';

/** The theme file is readable by its owner only. */
export const DEFAULT_THEME_FILE_MODE = 0o600;

export const DEFAULT_THEME = {
  $schema:
    'https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/src/modes/interactive/theme/theme-schema.json',
  name: DEFAULT_THEME_NAME,
  // Po Jade's quiet ink surfaces and green identity. Syntax colors retain
  // their meaning instead of making every operation a brand accent.
  vars: {
    bg: '#1c1c1c',
    bgAlt: '#171717',
    bgActive: '#2b2b2b',
    bgHover: '#2b2b2b',
    fg: '#dedede',
    fgAlt: '#b0b0b0',
    grey: '#343434',
    greyAlt: '#555555',
    blue: '#8cb5cc',
    darkBlue: '#284b64',
    cyan: '#8fc8c7',
    green: '#81cca3',
    lightGreen: '#a5d9b5',
    teal: '#8ec1ab',
    orange: '#d3ad83',
    red: '#e99185',
    violet: '#b0a0ce',
    magenta: '#c19aae',
    yellow: '#d6be82',
    lightYellow: '#e1cf9e',
    comment: '#a4a4a4',
    // Recessed diff bands retain readable syntax and quiet foreground text.
    diffAddedBg: '#152d20',
    diffRemovedBg: '#35201b',
  },
  colors: {
    accent: 'green',
    border: 'greyAlt',
    borderAccent: 'green',
    borderMuted: 'grey',
    success: 'green',
    error: 'red',
    warning: 'yellow',
    muted: 'fgAlt',
    dim: 'comment',
    text: 'fg',
    thinkingText: 'fgAlt',

    selectedBg: 'bgHover',
    userMessageBg: 'bgActive',
    userMessageText: 'fg',
    customMessageBg: '#292c2a',
    customMessageText: 'fg',
    customMessageLabel: 'green',
    toolPendingBg: 'bgAlt',
    // Doubles as the added/removed band behind a diff row, so it stays a wash
    // rather than a fill: syntax highlighting has to remain legible on top.
    toolSuccessBg: 'diffAddedBg',
    toolErrorBg: 'diffRemovedBg',
    toolTitle: 'green',
    toolOutput: 'fg',

    mdHeading: 'magenta',
    mdLink: 'blue',
    mdLinkUrl: 'comment',
    mdCode: 'cyan',
    mdCodeBlock: 'lightYellow',
    mdCodeBlockBorder: 'greyAlt',
    mdQuote: 'fgAlt',
    mdQuoteBorder: 'greyAlt',
    mdHr: 'greyAlt',
    mdListBullet: 'green',

    toolDiffAdded: 'lightGreen',
    toolDiffRemoved: 'red',
    toolDiffContext: 'fgAlt',

    syntaxComment: 'comment',
    syntaxKeyword: 'blue',
    syntaxFunction: 'magenta',
    syntaxVariable: 'violet',
    syntaxString: 'green',
    syntaxNumber: 'orange',
    syntaxType: 'yellow',
    syntaxOperator: 'orange',
    syntaxPunctuation: 'fgAlt',

    // A rising ramp from quiet ink through the semantic syntax ladder.
    thinkingOff: 'grey',
    thinkingMinimal: 'fgAlt',
    thinkingLow: 'darkBlue',
    thinkingMedium: 'blue',
    thinkingHigh: 'teal',
    thinkingXhigh: 'magenta',
    thinkingMax: 'red',

    bashMode: 'lightGreen',
  },
  export: {
    pageBg: 'bg',
    cardBg: 'bgAlt',
    infoBg: '#3b3526',
  },
} as const;

/** Where the default theme goes in `temporaryDirectory`, and its file content. */
export function defaultThemeFile(
  temporaryDirectory: string,
  path: Pick<Path.Path, 'join'>,
): { path: string; content: string } {
  return {
    path: path.join(temporaryDirectory, `${DEFAULT_THEME_NAME}.json`),
    content: `${JSON.stringify(DEFAULT_THEME, null, 2)}\n`,
  };
}
