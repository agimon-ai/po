import type {
  BambooBackdropImages,
  BambooBackdropLayout,
  RecoveryAction,
  StartupPageInput,
  StartupScreen,
  StartupScreenAction,
  StartupStepState,
} from './type';

export type {
  BambooBackdropImages,
  BambooBackdropLayout,
  RecoveryAction,
  StartupPageInput,
  StartupScreen,
} from './type';

const STARTUP_PALETTE_KEYS = [
  'deep',
  'bg',
  'hi',
  'text',
  'dim',
  'border-soft',
  'green',
  'panel',
  'border',
  'red',
  'orange',
  'selected',
  'on-selected',
] as const;
/** The page allows no scripts. Its buttons submit to this scheme, which only the main process handles. */
const RECOVERY_SCHEME = 'po-recovery:';
const RECOVERY_ACTIONS: readonly RecoveryAction[] = ['retry', 'open-log', 'safe-mode'];
const HEX_COLOR = /^#[\da-f]{6}$/iu;
const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u;
const WEBP_DATA_URL = /^data:image\/webp;base64,[A-Za-z0-9+/=]+$/u;
const ASPECT_RATIO = /^\d+\s*\/\s*\d+$/u;
const PERCENT_LENGTH = /^\d+(?:\.\d+)?%$/u;
const MAX_WIDTH_CALC = /^calc\(100% - \d+(?:\.\d+)?cqh\)$/u;

function validatePaletteCss(colors: unknown): string {
  if (typeof colors !== 'object' || colors === null) throw new Error('The startup palette is missing.');
  return STARTUP_PALETTE_KEYS.map((role) => {
    const color = (colors as Record<string, unknown>)[role];
    if (typeof color !== 'string' || !HEX_COLOR.test(color)) {
      throw new Error(`Invalid startup palette role: ${role}`);
    }
    return `--po-${role}:${color}`;
  }).join(';');
}

function validateBackdropImages(backdrop: BambooBackdropImages | undefined): BambooBackdropImages {
  if (backdrop === undefined) throw new Error('The startup backdrop images are missing.');
  for (const key of ['grain', 'topLeft', 'bottomLeft', 'right'] as const) {
    if (!WEBP_DATA_URL.test(backdrop[key])) {
      throw new Error(`Invalid startup backdrop layer: ${key}`);
    }
  }
  return backdrop;
}

function validateBackdropLayout(layout: BambooBackdropLayout | undefined): BambooBackdropLayout {
  if (layout === undefined) throw new Error('The startup backdrop layout is missing.');
  if (!ASPECT_RATIO.test(layout.right?.aspectRatio ?? '')) {
    throw new Error('Invalid startup backdrop layout: right.aspectRatio');
  }
  for (const key of ['topLeft', 'bottomLeft'] as const) {
    const layer = layout[key];
    if (!PERCENT_LENGTH.test(layer?.height ?? '') || !MAX_WIDTH_CALC.test(layer?.maxWidth ?? '')) {
      throw new Error(`Invalid startup backdrop layout: ${key}`);
    }
  }
  return layout;
}

const ALERT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 6v8M12 18v.01"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8.5 3.5 3.5L13 5"/></svg>';
const SPINNER = '<span class="spinner" aria-hidden="true"></span>';

const STEP_MARK: Record<StartupStepState, string> = { done: CHECK_ICON, current: SPINNER, waiting: '' };
const STEP_WORD: Record<StartupStepState, string> = { done: 'Done', current: 'In progress', waiting: 'Waiting' };

function stepItem({ label, state }: { label: string; state: StartupStepState }): string {
  const current = state === 'current' ? ' aria-current="step"' : '';
  return `<li class="${state}"${current}><span class="state" aria-hidden="true">${STEP_MARK[state]}</span>${label}<span class="sr-only">: ${STEP_WORD[state]}</span></li>`;
}

function actionButton({ label, action, busy, disabled }: StartupScreenAction, index: number): string {
  const attributes = [
    ` formaction="${RECOVERY_SCHEME}${action}"`,
    index === 0 ? ' class="primary"' : '',
    busy || disabled ? ' disabled' : '',
    busy ? ' aria-busy="true"' : '',
  ].join('');
  return `<button type="submit"${attributes}>${busy ? SPINNER : ''}${label}</button>`;
}

/** Wraps the items in their container, or leaves the block out when the screen has none. */
function block(open: string, items: readonly string[] | undefined, close: string): string {
  return items === undefined ? '' : open + items.join('') + close;
}

function screenMain({ title, message, tone, steps, facts, actions }: StartupScreen, iconUrl: string): string {
  const failed = tone !== undefined;
  return [
    failed ? '<main>' : '<main role="status" aria-live="polite">',
    failed
      ? `<span class="badge ${tone}" aria-hidden="true">${ALERT_ICON}</span>`
      : `<img class="mark" src="${iconUrl}" alt="">`,
    `<h1>${title}</h1>`,
    `<p${failed ? ' role="alert"' : ''}>${message}</p>`,
    block('<ol class="steps">', steps?.map(stepItem), '</ol>'),
    block(
      '<dl class="facts">',
      facts?.map(({ term, detail }) => `<div><dt>${term}</dt><dd>${detail}</dd></div>`),
      '</dl>',
    ),
    block('<form class="actions">', actions?.map(actionButton), '</form>'),
    '</main>',
  ].join('\n');
}

/** The action a navigation from the startup page asks for, or undefined for any other address. */
export function recoveryActionFromUrl(url: string): RecoveryAction | undefined {
  if (!url.startsWith(RECOVERY_SCHEME)) return undefined;
  // Submitting the form adds an empty query.
  const name = url.slice(RECOVERY_SCHEME.length).replace(/\?$/u, '');
  return RECOVERY_ACTIONS.find((action) => action === name);
}

/**
 * Renders the script-free Desktop startup HTML using embedded Bamboo Day layers and the bundled
 * light palette. Shared by the Electron window adapter and its Storybook preview.
 */
export function renderStartupHtml(input: StartupPageInput, screen: StartupScreen): string {
  if (!PNG_DATA_URL.test(input.iconUrl)) {
    throw new Error('The startup icon must be an embedded PNG image.');
  }
  const paletteCss = validatePaletteCss(input.colors);
  const backdrop = validateBackdropImages(input.backdrop);
  const layout = validateBackdropLayout(input.layout);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${screen.title}</title>
  <style>
    :root { color-scheme: light; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; ${paletteCss} }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; isolation: isolate; color: var(--po-hi); background: var(--po-deep); }
    .bamboo { position: fixed; inset: 0; z-index: -1; container-type: size; pointer-events: none; overflow: hidden; user-select: none; background-color: var(--po-deep); }
    .bamboo img { position: absolute; display: block; }
    .bamboo .grain { inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: .5; mix-blend-mode: overlay; }
    .bamboo .top-left { top: 0; left: 0; width: auto; height: ${layout.topLeft.height}; max-width: ${layout.topLeft.maxWidth}; object-fit: contain; object-position: top left; }
    .bamboo .bottom-left { bottom: 0; left: 0; width: auto; height: ${layout.bottomLeft.height}; max-width: ${layout.bottomLeft.maxWidth}; object-fit: contain; object-position: bottom left; }
    .bamboo .right { right: 0; bottom: 0; height: 100%; aspect-ratio: ${layout.right.aspectRatio}; }
    .bamboo::after { content: ''; position: absolute; inset: 0; background: radial-gradient(ellipse max(28rem, 38vw) 62% at 50% 50%, color-mix(in srgb, var(--po-deep) 88%, transparent) 45%, transparent 100%); }
    main { position: relative; z-index: 1; display: grid; justify-items: center; gap: 18px; padding: 40px; text-align: center; }
    .mark { width: 72px; height: 72px; border-radius: 18px; box-shadow: 0 18px 60px #0009; }
    h1 { margin: 4px 0 0; font-size: 24px; letter-spacing: .02em; }
    p { max-width: 520px; margin: 0; color: var(--po-text); font-size: 14px; line-height: 1.6; }
    .spinner { width: 24px; height: 24px; border: 2px solid var(--po-border-soft); border-top-color: var(--po-green); border-radius: 50%; animation: spin .8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; border-color: var(--po-green); } }
    .badge { display: grid; place-items: center; width: 48px; height: 48px; border: 1px solid currentColor; border-radius: 50%; background: var(--po-panel); }
    .badge.error { color: var(--po-red); }
    .badge.caution { color: var(--po-orange); }
    .badge svg { width: 24px; height: 24px; }
    .steps { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; text-align: left; font-size: 13px; }
    .steps li { display: flex; align-items: center; gap: 10px; color: var(--po-dim); }
    .steps li.current { color: var(--po-hi); font-weight: 600; }
    .steps .state { display: grid; place-items: center; flex: none; width: 16px; height: 16px; }
    .steps .done .state { color: var(--po-green); }
    .steps .waiting .state::before { content: ''; width: 8px; height: 8px; border: 1px solid var(--po-border); border-radius: 50%; }
    .steps .spinner, button .spinner { width: 14px; height: 14px; }
    button .spinner { border-color: var(--po-on-selected); border-top-color: transparent; }
    .facts { display: grid; gap: 12px; max-width: 520px; margin: 0; padding: 16px; border: 1px solid var(--po-border-soft); border-radius: 5px; background: var(--po-panel); text-align: left; font-size: 13px; line-height: 1.5; }
    .facts dt { color: var(--po-hi); font-weight: 600; }
    .facts dd { margin: 0; color: var(--po-text); }
    .actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
    button { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 14px; border: 1px solid var(--po-border); border-radius: 5px; color: var(--po-text); background: var(--po-panel); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
    button.primary { border-color: var(--po-selected); color: var(--po-on-selected); background: var(--po-selected); font-weight: 600; }
    button:focus-visible { outline: 2px solid var(--po-green); outline-offset: 2px; }
    button:disabled { cursor: default; }
    button:disabled:not(.primary) { opacity: .5; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  </style>
</head>
<body>
  <div class="bamboo" aria-hidden="true" data-testid="bamboo-backdrop">
    <img class="grain" data-bamboo-layer="grain" src="${backdrop.grain}" alt="" draggable="false">
    <img class="top-left" data-bamboo-layer="topLeft" src="${backdrop.topLeft}" alt="" draggable="false">
    <img class="bottom-left" data-bamboo-layer="bottomLeft" src="${backdrop.bottomLeft}" alt="" draggable="false">
    <img class="right" data-bamboo-layer="right" src="${backdrop.right}" alt="" draggable="false">
  </div>
  ${screenMain(screen, input.iconUrl)}
</body>
</html>`;
}

/** Encodes the Desktop startup page as a self-contained `data:text/html` URL for Electron. */
export function startupPageDataUrl(input: StartupPageInput, screen: StartupScreen): string {
  return `data:text/html;charset=UTF-8,${encodeURIComponent(renderStartupHtml(input, screen))}`;
}
