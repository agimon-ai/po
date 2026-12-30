import { DEFAULT_THEME } from '@agimon-ai/po-ui/theme';

const FORCE_COLOR_ENV = 'FORCE_COLOR';
const NO_COLOR_ENV = 'NO_COLOR';
const DUMB_TERMINAL = 'dumb';
const ANSI_PREFIX = '\u001B[';
const ANSI_RESET = `${ANSI_PREFIX}0m`;
type Paint = (text: string) => string;

export interface TerminalPalette {
  accent: Paint;
  badge: Paint;
  error: Paint;
  heading: Paint;
  key: Paint;
  kept: Paint;
  muted: Paint;
  path: Paint;
  strong: Paint;
  success: Paint;
  warning: Paint;
}

interface PaintOptions {
  background?: string;
  bold?: boolean;
}

export function colorEnabled(output: { isTTY?: boolean }, environment: Record<string, string | undefined>): boolean {
  const forced = environment[FORCE_COLOR_ENV];
  if (forced === '0') return false;
  if (forced !== undefined) return true;
  if (environment[NO_COLOR_ENV] !== undefined) return false;
  return output.isTTY === true && environment.TERM !== DUMB_TERMINAL;
}

function rgbCode(prefix: 38 | 48, hex: string): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = (value >> 16) & 0xff;
  const green = (value >> 8) & 0xff;
  const blue = value & 0xff;
  return `${String(prefix)};2;${String(red)};${String(green)};${String(blue)}`;
}

function painter(enabled: boolean, foreground: string, options: PaintOptions = {}): Paint {
  if (!enabled) return (text) => text;
  const codes = [rgbCode(38, foreground)];
  if (options.background) codes.push(rgbCode(48, options.background));
  if (options.bold) codes.unshift('1');
  const opening = `${ANSI_PREFIX}${codes.join(';')}m`;
  return (text) => `${opening}${text}${ANSI_RESET}`;
}

export function createPalette(enabled: boolean): TerminalPalette {
  const { vars } = DEFAULT_THEME;
  const accent = painter(enabled, vars.green);
  const badgePaint = painter(enabled, vars.bg, { background: vars.green, bold: true });
  return {
    accent,
    badge: enabled ? (text) => badgePaint(` ${text} `) : (text) => text,
    error: painter(enabled, vars.red, { bold: true }),
    heading: painter(enabled, vars.green, { bold: true }),
    key: painter(enabled, vars.cyan),
    kept: painter(enabled, vars.violet),
    muted: painter(enabled, vars.comment),
    path: painter(enabled, vars.cyan),
    strong: painter(enabled, vars.fg, { bold: true }),
    success: painter(enabled, vars.green, { bold: true }),
    warning: painter(enabled, vars.yellow),
  };
}
