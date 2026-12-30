// Imports nothing at runtime: the web and native cards share it, and the native
// bundle may not load the web contract.

/** Lines a computer tool card shows before it expands, on web and native alike. */
export const COMPUTER_TOOL_COLLAPSED_LINES = 8;
/** Elements of an observation the native card lists before it expands. */
export const COMPUTER_ELEMENTS_PREVIEW = 5;
/** Script log lines the native card lists before it expands. */
export const COMPUTER_LOGS_PREVIEW = 3;

const MS_PER_SECOND = 1000;

/** Person-facing title for each computer-use tool card header. */
export function computerToolTitle(toolName: string): string {
  switch (toolName) {
    case 'computer_action':
      return 'Computer action';
    case 'computer_state':
      return 'Inspect approved target';
    case 'computer_targets':
      return 'List windows';
    case 'computer_request':
      return 'Request control';
    default:
      return toolName;
  }
}

/**
 * The computer_action call as its two pieces: the action kind first, the element
 * it targets second. Either may be missing; the empty ones are dropped.
 */
export function computerActionCallParts(args: Readonly<Record<string, unknown>>): readonly string[] {
  const kind = typeof args.kind === 'string' ? args.kind : '';
  const ref = typeof args.elementRef === 'string' ? args.elementRef : '';
  return [kind, ref].filter(Boolean);
}

/** The computer_exec call's summary: the script it ran. */
export function computerExecCallSummary(args: Readonly<Record<string, unknown>>): string {
  return typeof args.scriptPath === 'string' ? args.scriptPath : '';
}

/**
 * The script path as its folder and its file name, so a phone header can let the
 * folder truncate while the script name stays whole.
 */
export function computerExecPathParts(path: string): {
  readonly folder: string;
  readonly name: string;
} {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? { folder: '', name: path } : { folder: path.slice(0, cut + 1), name: path.slice(cut + 1) };
}

export interface ComputerElementView {
  readonly ref: string;
  /** The accessibility role in words: `AXTextField` reads `text field`. */
  readonly role: string;
  /** The label, else the value, else empty. */
  readonly label: string;
  readonly enabled: boolean;
  readonly secure: boolean;
}

export interface ComputerObservationView {
  readonly applicationName: string;
  readonly windowTitle: string;
  readonly elements: readonly ComputerElementView[];
  /** The next page's offset when more elements exist than this page holds. */
  readonly nextOffset?: number;
  readonly truncated: boolean;
  readonly screenshotArtifact?: string;
}

export interface ComputerFieldView {
  readonly key: string;
  readonly value: string;
}

export interface ComputerRunView {
  /** The script's return value as short key and value pairs, never raw JSON. */
  readonly fields: readonly ComputerFieldView[];
  readonly logs: readonly string[];
  readonly actions?: number;
  readonly observations?: number;
  /** `3.4s`, from the run's metrics. */
  readonly duration?: string;
  readonly observation?: ComputerObservationView;
}

export interface ComputerFailureView {
  readonly reason: string;
  /** Actions that finished before the run stopped, so the agent does not replay them. */
  readonly completedActions?: number;
  readonly outcomeUncertain: boolean;
}

/** What a computer tool result says, parsed and validated; `text` only when it is not JSON the card knows. */
export type ComputerResultView =
  | {
      readonly kind: 'observation';
      readonly observation: ComputerObservationView;
    }
  | { readonly kind: 'run'; readonly run: ComputerRunView }
  | { readonly kind: 'applied' }
  | {
      readonly kind: 'launched';
      readonly applicationName: string;
      readonly bundleId: string;
    }
  | { readonly kind: 'failure'; readonly failure: ComputerFailureView }
  | { readonly kind: 'text'; readonly lines: readonly string[] };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** The result's text blocks joined; images (the screenshot) are dropped, as the web cards drop them. */
export function computerResultText(content: readonly unknown[]): string {
  return content
    .flatMap((block) => {
      const entry = record(block);
      return entry?.type === 'text' && typeof entry.text === 'string' ? [entry.text] : [];
    })
    .join('\n');
}

/** `AXTextField` as `text field`; a role without the AX prefix is kept as it came. */
export function computerRoleWords(role: string): string {
  if (!role.startsWith('AX')) return role;
  return role
    .slice(2)
    .replace(/([a-z])([A-Z])/gu, '$1 $2')
    .toLowerCase();
}

function element(value: unknown): ComputerElementView[] {
  const entry = record(value);
  if (entry === undefined || typeof entry.ref !== 'string') return [];
  return [
    {
      ref: entry.ref,
      role: computerRoleWords(text(entry.role)),
      label: text(entry.label) || text(entry.value),
      enabled: entry.enabled !== false,
      secure: entry.secure === true,
    },
  ];
}

/** An observation when the value is one: an application name and an element list. */
export function computerObservationView(value: unknown): ComputerObservationView | undefined {
  const entry = record(value);
  if (entry === undefined || typeof entry.applicationName !== 'string' || !Array.isArray(entry.elements))
    return undefined;
  const nextOffset = count(entry.nextOffset);
  const artifact = text(entry.screenshotArtifact);
  return {
    applicationName: entry.applicationName,
    windowTitle: text(entry.windowTitle),
    elements: entry.elements.flatMap(element),
    truncated: entry.truncated === true || nextOffset !== undefined,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(artifact.length > 0 ? { screenshotArtifact: artifact } : {}),
  };
}

/** One value of a script result as a short phrase: scalars as they read, collections by their size. */
function phrase(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `${String(value.length)} item${value.length === 1 ? '' : 's'}`;
  const size = Object.keys(value as object).length;
  return `${String(size)} field${size === 1 ? '' : 's'}`;
}

/** A script's return value as fields: an object's own keys, or one `result` field for anything else. */
export function computerResultFields(value: unknown): ComputerFieldView[] {
  if (value === undefined) return [];
  const entry = record(value);
  if (entry === undefined) return [{ key: 'result', value: phrase(value) }];
  return Object.entries(entry).map(([key, field]) => ({
    key,
    value: phrase(field),
  }));
}

function run(entry: Record<string, unknown>): ComputerRunView | undefined {
  if (!Array.isArray(entry.logs)) return undefined;
  const observation = computerObservationView(entry.observation);
  const metrics = record(entry.metrics);
  const actions = count(metrics?.actions);
  const observations = count(metrics?.observations);
  const durationMs = count(metrics?.durationMs);
  return {
    fields: computerResultFields(entry.result),
    logs: entry.logs.filter((line): line is string => typeof line === 'string'),
    ...(actions === undefined ? {} : { actions }),
    ...(observations === undefined ? {} : { observations }),
    ...(durationMs === undefined ? {} : { duration: `${(durationMs / MS_PER_SECOND).toFixed(1)}s` }),
    ...(observation === undefined ? {} : { observation }),
  };
}

function failure(entry: Record<string, unknown>): ComputerFailureView | undefined {
  if (typeof entry.error !== 'string') return undefined;
  const completedActions = count(entry.completedActions);
  return {
    reason: entry.error,
    ...(completedActions === undefined ? {} : { completedActions }),
    outcomeUncertain: entry.outcomeUncertain === true,
  };
}

/** The text as lines a card can count: CRLF folded, tabs widened, trailing blank lines dropped. */
function lines(value: string): string[] {
  if (value.length === 0) return [];
  const split = value.replaceAll('\r\n', '\n').replaceAll('\t', '  ').split('\n');
  while (split.length > 0 && split.at(-1)?.trim() === '') split.pop();
  return split;
}

/**
 * A computer tool result as the card lays it out. The tools answer in JSON (an
 * observation, an action's outcome, a script run, a script failure) or in a
 * plain sentence when they fail early; anything that does not parse as a shape
 * the card knows falls back to its text lines.
 */
export function computerResultView(content: readonly unknown[]): ComputerResultView {
  const raw = computerResultText(content);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'text', lines: lines(raw) };
  }
  const entry = record(parsed);
  const observation = computerObservationView(parsed);
  if (observation !== undefined) return { kind: 'observation', observation };
  const ran = entry === undefined ? undefined : run(entry);
  if (ran !== undefined) return { kind: 'run', run: ran };
  const failed = entry === undefined ? undefined : failure(entry);
  if (failed !== undefined) return { kind: 'failure', failure: failed };
  if (entry?.launched === true && typeof entry.applicationName === 'string')
    return {
      kind: 'launched',
      applicationName: entry.applicationName,
      bundleId: text(entry.bundleId),
    };
  if (entry?.applied === true) return { kind: 'applied' };
  return { kind: 'text', lines: lines(raw) };
}

/** How many rows the view holds back while collapsed, so the card offers expand only when it reveals something. */
export function computerResultHidden(view: ComputerResultView): number {
  switch (view.kind) {
    case 'observation':
      return Math.max(0, view.observation.elements.length - COMPUTER_ELEMENTS_PREVIEW);
    case 'run':
      return Math.max(0, view.run.logs.length - COMPUTER_LOGS_PREVIEW);
    case 'text':
      return Math.max(0, view.lines.length - COMPUTER_TOOL_COLLAPSED_LINES);
    default:
      return 0;
  }
}
