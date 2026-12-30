import type { ToolResultView } from '@agimon-ai/po-core/web';
import type { MessageLine, MessageLineTone } from '@agimon-ai/po-web-components';

/**
 * The cockpit half of src/services/voiceToolRender.ts: the catalog,
 * batch, and narration shapes reduced to toned lines so the cards stay a
 * thin mapping and the parsing is testable without a DOM. The tool names and
 * shape guards are duplicated from po-core because web/
 * may import only this package's own pure modules.
 */

export const VOICE_DESCRIBE_TOOL = 'describe_voice_tools';
export const VOICE_USE_TOOL = 'use_voice_tools';
export const VOICE_NARRATE_TOOL = 'narrate';
export const VOICE_TRANSFER_TOOL = 'transfer_voice';
export const VOICE_STATUS_TOOL = 'voice_status';
export const VOICE_TOOL_NAMES = [
  VOICE_DESCRIBE_TOOL,
  VOICE_USE_TOOL,
  VOICE_NARRATE_TOOL,
  VOICE_TRANSFER_TOOL,
  VOICE_STATUS_TOOL,
] as const;

/** The toned lines the shared MessageLines draws; the vocabulary is the components package's. */
export type LineTone = MessageLineTone;
export type ToolLine = MessageLine;

export interface VoiceCallSummary {
  glyph?: string;
  action: string;
  /** A capability name or a narration preview; accented when it is a name. */
  detail?: string;
  detailIsName: boolean;
}

export interface VoiceRenderOptions {
  expanded: boolean;
  isError: boolean;
  isPartial: boolean;
}

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

type JsonRecord = Record<string, unknown>;

interface StatusStyle {
  tone: LineTone;
  glyph: string;
  label: string;
}

const COLLAPSED_CATALOG_ROWS = 6;
const COLLAPSED_RESULT_ROWS = 8;
const PREVIEW_LENGTH = 72;
const FAILED: StatusStyle = { tone: 'error', glyph: '✗', label: 'failed' };
const STATUS: Record<string, StatusStyle> = {
  playing: { tone: 'warning', glyph: '◐', label: 'playing' },
  completed: { tone: 'success', glyph: '✓', label: 'completed' },
  interrupted: { tone: 'warning', glyph: '⊘', label: 'interrupted' },
  superseded: { tone: 'dim', glyph: '○', label: 'superseded' },
  failed: FAILED,
  rejected: { tone: 'error', glyph: '✗', label: 'rejected' },
  cancelled: { tone: 'warning', glyph: '⊘', label: 'cancelled' },
  stopped: { tone: 'warning', glyph: '■', label: 'stopped' },
  not_executed: { tone: 'dim', glyph: '○', label: 'not executed' },
  preflight_failed: { tone: 'error', glyph: '✗', label: 'preflight failed' },
};

function statusLabel(style: StatusStyle, t?: Translate): string {
  switch (style.label) {
    case 'playing':
      return t?.('voice.ui.playing', 'playing') ?? 'playing';
    case 'completed':
      return t?.('voice.ui.completed', 'completed') ?? 'completed';
    case 'interrupted':
      return t?.('voice.ui.interrupted', 'interrupted') ?? 'interrupted';
    case 'superseded':
      return t?.('voice.ui.superseded', 'superseded') ?? 'superseded';
    case 'failed':
      return t?.('voice.ui.failed', 'failed') ?? 'failed';
    case 'rejected':
      return t?.('voice.ui.rejected', 'rejected') ?? 'rejected';
    case 'cancelled':
      return t?.('voice.ui.cancelled', 'cancelled') ?? 'cancelled';
    case 'stopped':
      return t?.('voice.ui.stopped', 'stopped') ?? 'stopped';
    case 'not executed':
      return t?.('voice.ui.notExecuted', 'not executed') ?? 'not executed';
    case 'preflight failed':
      return t?.('voice.ui.preflightFailed', 'preflight failed') ?? 'preflight failed';
    default:
      return style.label;
  }
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function definedRecord(value: JsonRecord | undefined): value is JsonRecord {
  return value !== undefined;
}

function inlineText(value: string): string {
  let normalized = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    normalized += code <= 31 || code === 127 ? ' ' : character;
  }
  return normalized.replace(/\s+/gu, ' ').trim();
}

function readString(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' ? inlineText(value) || undefined : undefined;
}

function readNumber(record: JsonRecord | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function textBlocks(result: ToolResultView | null): string[] {
  if (!result) return [];
  return result.content.flatMap((item) => {
    const record = asRecord(item);
    return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
  });
}

function parseRecord(text: string | undefined): JsonRecord | undefined {
  if (!text) return undefined;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    // Plain-text results are the fallback shape, not a failure.
    return undefined;
  }
}

function payload(result: ToolResultView | null): JsonRecord | undefined {
  return asRecord(result?.details) ?? parseRecord(textBlocks(result)[0]);
}

function line(text: string, tone: LineTone, extra: Omit<ToolLine, 'text' | 'tone'> = {}): ToolLine {
  return { text, tone, ...extra };
}

function requestedNames(args: JsonRecord): string[] {
  const names = args.names;
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
}

function requestedCalls(args: JsonRecord): JsonRecord[] {
  const calls = args.calls;
  return Array.isArray(calls) ? calls.map(asRecord).filter(definedRecord) : [];
}

/** The header beside the tool name, per tool: discover, run, or narrate. */
export function voiceCallSummary(toolName: string, args: JsonRecord, t?: Translate): VoiceCallSummary {
  if (toolName === VOICE_STATUS_TOOL) {
    return {
      glyph: '☰',
      action: t?.('voice.ui.discover', 'discover') ?? 'discover',
      detail: toolName,
      detailIsName: true,
    };
  }
  if (toolName === VOICE_NARRATE_TOOL) {
    const speech = typeof args.text === 'string' ? inlineText(args.text) : '';
    const preview = speech.length > PREVIEW_LENGTH ? `${speech.slice(0, PREVIEW_LENGTH - 3)}…` : speech;
    return {
      action: t?.('voice.ui.narrateAction', 'narrate') ?? 'narrate',
      ...(preview ? { detail: preview } : {}),
      detailIsName: false,
    };
  }
  if (toolName === VOICE_TRANSFER_TOOL) {
    const target = readNumber(args, 'target');
    return {
      glyph: '↪',
      action: t?.('voice.ui.handOff', 'hand off') ?? 'hand off',
      ...(target === undefined
        ? {}
        : { detail: t?.('voice.ui.target', 'target {target}', { target }) ?? `target ${target}` }),
      detailIsName: false,
    };
  }
  if (toolName === VOICE_DESCRIBE_TOOL) {
    const names = requestedNames(args);
    if (names.length === 1)
      return {
        glyph: '☰',
        action: t?.('voice.ui.discover', 'discover') ?? 'discover',
        detail: names[0],
        detailIsName: true,
      };
    if (names.length > 1) {
      return {
        glyph: '☰',
        action: t?.('voice.ui.discover', 'discover') ?? 'discover',
        detail:
          t?.('voice.ui.capabilities', '· {count} capabilities', { count: names.length }) ??
          `· ${names.length} capabilities`,
        detailIsName: false,
      };
    }
    return { glyph: '☰', action: t?.('voice.ui.discover', 'discover') ?? 'discover', detailIsName: false };
  }
  const calls = requestedCalls(args);
  if (calls.length === 1) {
    const name = readString(calls[0], 'name');
    return {
      glyph: '▶',
      action: t?.('voice.ui.run', 'run') ?? 'run',
      ...(name ? { detail: name } : {}),
      detailIsName: name !== undefined,
    };
  }
  if (calls.length > 1)
    return {
      glyph: '▶',
      action: t?.('voice.ui.run', 'run') ?? 'run',
      detail:
        t?.('voice.ui.capabilities', '· {count} capabilities', { count: calls.length }) ??
        `· ${calls.length} capabilities`,
      detailIsName: false,
    };
  return { glyph: '▶', action: t?.('voice.ui.run', 'run') ?? 'run', detailIsName: false };
}

function schemaType(schema: JsonRecord): string {
  const values = schema.enum;
  if (Array.isArray(values)) {
    const labels = values.filter((value): value is string | number | boolean =>
      ['string', 'number', 'boolean'].includes(typeof value),
    );
    if (labels.length > 0) return labels.join(' | ');
  }
  const literal = schema.const;
  if (['string', 'number', 'boolean'].includes(typeof literal)) return String(literal);
  const type = schema.type;
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string').join(' | ');
  if (Array.isArray(schema.anyOf)) {
    const variants = schema.anyOf.map(asRecord).filter(definedRecord).map(schemaType).filter(Boolean);
    if (variants.length > 0) return variants.join(' | ');
  }
  return 'value';
}

function schemaSummary(value: unknown): string | undefined {
  const schema = asRecord(value);
  const properties = asRecord(schema?.properties);
  if (!schema || !properties) return undefined;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : [],
  );
  const fields = Object.entries(properties).map(([name, field]) => {
    const fieldRecord = asRecord(field);
    const type = fieldRecord ? schemaType(fieldRecord) : 'value';
    return `${name}${required.has(name) ? '' : '?'}: ${type}`;
  });
  return fields.length > 0 ? fields.join(', ') : '{}';
}

function catalogToolLines(tool: JsonRecord, expanded: boolean, t?: Translate): ToolLine[] {
  const enabled = tool.enabled === true;
  const name = readString(tool, 'name') ?? t?.('voice.ui.capability', 'capability') ?? 'capability';
  const label = readString(tool, 'label') ?? name;
  const lines = [
    line(
      `${enabled ? '●' : '○'} ${label} · ${name}${enabled ? '' : ` · ${t?.('voice.ui.disabled', 'disabled') ?? 'disabled'}`}`,
      enabled ? 'text' : 'dim',
    ),
  ];
  if (!expanded) return lines;
  const description = readString(tool, 'description');
  const input = schemaSummary(tool.inputSchema);
  if (description) lines.push(line(description, 'muted', { indent: true }));
  if (input)
    lines.push(
      line(t?.('voice.ui.inputSchema', 'input  {schema}', { schema: input }) ?? `input  ${input}`, 'dim', {
        indent: true,
      }),
    );
  return lines;
}

function catalogLines(snapshot: JsonRecord, expanded: boolean, t?: Translate): ToolLine[] {
  const tools = Array.isArray(snapshot.tools) ? snapshot.tools.map(asRecord).filter(definedRecord) : [];
  const conflicts = Array.isArray(snapshot.conflicts) ? snapshot.conflicts.map(asRecord).filter(definedRecord) : [];
  const unknownNames = Array.isArray(snapshot.unknownNames)
    ? snapshot.unknownNames.filter((name): name is string => typeof name === 'string')
    : [];
  const revision = readNumber(snapshot, 'catalogRevision');
  const count = tools.length;
  const countLabel =
    count === 1
      ? (t?.('voice.ui.oneVoiceCapability', '{count} voice capability', { count }) ?? `${count} voice capability`)
      : (t?.('voice.ui.voiceCapabilities', '{count} voice capabilities', { count }) ?? `${count} voice capabilities`);
  const summary =
    countLabel +
    (revision === undefined
      ? ''
      : ` · ${t?.('voice.ui.catalogRevision', 'catalog rev {revision}', { revision }) ?? `catalog rev ${revision}`}`);
  const visible = expanded ? tools : tools.slice(0, COLLAPSED_CATALOG_ROWS);
  const lines = [line(summary, 'muted'), ...visible.flatMap((tool) => catalogToolLines(tool, expanded, t))];
  const hidden = tools.length - visible.length;
  if (hidden > 0)
    lines.push(line(t?.('voice.ui.more', '… {count} more', { count: hidden }) ?? `… ${hidden} more`, 'dim'));
  if (tools.length === 0)
    lines.push(
      line(
        t?.('voice.ui.noCapabilities', 'No voice capabilities are currently registered.') ??
          'No voice capabilities are currently registered.',
        'dim',
      ),
    );

  for (const conflict of conflicts) {
    const name = readString(conflict, 'name') ?? t?.('voice.ui.capability', 'capability') ?? 'capability';
    const message =
      readString(conflict, 'message') ??
      t?.('voice.ui.conflictingRegistrations', 'Conflicting registrations.') ??
      'Conflicting registrations.';
    lines.push(line(`! ${name} · ${message}`, 'warning'));
  }
  if (unknownNames.length > 0)
    lines.push(
      line(
        `? ${t?.('voice.ui.unknownNames', 'Unknown: {names}', { names: unknownNames.join(', ') }) ?? `Unknown: ${unknownNames.join(', ')}`}`,
        'warning',
      ),
    );
  return lines;
}

function simpleValue(value: unknown): string | undefined {
  if (typeof value === 'string') return inlineText(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const items = value.map(simpleValue);
    return items.every((item) => item !== undefined) ? items.join(', ') || 'none' : undefined;
  }
  return undefined;
}

function resultValueLines(value: unknown): ToolLine[] {
  const direct = simpleValue(value);
  if (direct !== undefined) return [line(direct, 'text', { indent: true })];
  const record = asRecord(value);
  if (!record) return [];
  return Object.entries(record).flatMap(([key, field]) => {
    const formatted = simpleValue(field);
    return formatted === undefined ? [] : [line(`${key} ${formatted}`, 'text', { indent: true })];
  });
}

function errorMessage(value: JsonRecord): string | undefined {
  return readString(asRecord(value.error), 'message');
}

function batchItemLines(item: JsonRecord, expanded: boolean, t?: Translate): ToolLine[] {
  const name = readString(item, 'name') ?? t?.('voice.ui.capability', 'capability') ?? 'capability';
  const status = readString(item, 'status') ?? 'failed';
  const style = STATUS[status] ?? FAILED;
  const message = errorMessage(item);
  const lines = [
    line(`${style.glyph} ${name} · ${statusLabel(style, t)}${message ? ` · ${message}` : ''}`, style.tone),
  ];
  if (status === 'completed' && (expanded || item.result !== undefined)) lines.push(...resultValueLines(item.result));
  return lines;
}

function batchLines(batch: JsonRecord, expanded: boolean, t?: Translate): ToolLine[] {
  const results = Array.isArray(batch.results) ? batch.results.map(asRecord).filter(definedRecord) : [];
  const errors = Array.isArray(batch.errors) ? batch.errors.map(asRecord).filter(definedRecord) : [];
  const status = readString(batch, 'status') ?? 'failed';
  const style = STATUS[status] ?? FAILED;
  const count = results.length;
  const calls =
    count === 1
      ? (t?.('voice.ui.oneCall', '{count} call', { count }) ?? `${count} call`)
      : (t?.('voice.ui.calls', '{count} calls', { count }) ?? `${count} calls`);
  const summary = `${style.glyph} ${t?.('voice.ui.batchOutcome', 'Voice batch {status} · {calls}', { status: statusLabel(style, t), calls }) ?? `Voice batch ${statusLabel(style, t)} · ${calls}`}`;
  const visible = expanded ? results : results.slice(0, COLLAPSED_RESULT_ROWS);
  const lines = [
    line(summary, style.tone, { bold: true }),
    ...visible.flatMap((item) => batchItemLines(item, expanded, t)),
  ];
  const hidden = results.length - visible.length;
  if (hidden > 0)
    lines.push(line(t?.('voice.ui.more', '… {count} more', { count: hidden }) ?? `… ${hidden} more`, 'dim'));
  for (const error of errors) {
    const message = readString(error, 'message');
    if (message && !results.some((item) => errorMessage(item) === message)) lines.push(line(`✗ ${message}`, 'error'));
  }
  return lines;
}

function errorLines(details: JsonRecord, t?: Translate): ToolLine[] | undefined {
  const error = asRecord(details.error);
  if (!error) return undefined;
  const message =
    readString(error, 'message') ??
    t?.('voice.ui.capabilityFailed', 'Voice capability failed.') ??
    'Voice capability failed.';
  return [
    line(
      `✗ ${message}${error.retryable === true ? ` · ${t?.('voice.ui.retryable', 'retryable') ?? 'retryable'}` : ''}`,
      'error',
    ),
  ];
}

function fallbackLines(result: ToolResultView | null, options: VoiceRenderOptions, t?: Translate): ToolLine[] {
  const text = inlineText(
    textBlocks(result)[0] ??
      (options.isPartial
        ? (t?.('voice.ui.running', 'running') ?? 'running')
        : (t?.('voice.ui.noResultDetails', 'No result details.') ?? 'No result details.')),
  );
  const glyph = options.isPartial ? '◐' : options.isError ? '✗' : '✓';
  const tone: LineTone = options.isPartial ? 'warning' : options.isError ? 'error' : 'muted';
  return [line(`${glyph} ${text}`, tone)];
}

function narrationLines(result: ToolResultView | null, options: VoiceRenderOptions, t?: Translate): ToolLine[] {
  const details = payload(result);
  const error = details ? errorLines(details, t) : undefined;
  if (error) return error;
  const outcome = readString(details, 'outcome') ?? (options.isPartial ? 'playing' : undefined);
  if (!outcome) return fallbackLines(result, options, t);
  const style = STATUS[outcome] ?? FAILED;
  return [
    line(
      `${style.glyph} ${t?.('voice.ui.narrationOutcome', 'Narration {status}', { status: statusLabel(style, t) }) ?? `Narration ${statusLabel(style, t)}`}`,
      style.tone,
    ),
  ];
}

/** Localized labels for known voice states; unknown values remain diagnostic literals. */
export function voiceStatusLabel(value: string, t?: Translate): string {
  switch (value) {
    case 'active':
      return t?.('voice.ui.active', 'active') ?? 'active';
    case 'starting':
      return t?.('voice.ui.starting', 'starting') ?? 'starting';
    case 'stopping':
      return t?.('voice.ui.stopping', 'stopping') ?? 'stopping';
    case 'disabled':
      return t?.('voice.ui.disabled', 'disabled') ?? 'disabled';
    case 'idle':
      return t?.('voice.ui.idle', 'idle') ?? 'idle';
    case 'recording':
      return t?.('voice.ui.recording', 'recording') ?? 'recording';
    case 'transcribing':
      return t?.('voice.ui.transcribing', 'transcribing') ?? 'transcribing';
    case 'live':
      return t?.('voice.ui.liveMode', 'live') ?? 'live';
    case 'legacy':
      return t?.('voice.ui.legacyMode', 'legacy') ?? 'legacy';
    default:
      return value;
  }
}

/** The voice status `transfer_voice` returns after a local handoff (voiceServer's `status()`). */
export interface VoiceStatusView {
  state: string;
  /** active reads as running, starting/stopping as in flight, anything else as idle. */
  phase: 'active' | 'pending' | 'idle';
  mode: string;
  manual?: string;
  muted: boolean;
  error?: string;
}

/** One flat key and value of a JSON result no card knows the shape of. */
export interface VoiceField {
  key: string;
  value: string;
}

/** A facade result laid out by shape: toned lines, the voice status, or a flat field list for other JSON. */
export type VoiceResultView =
  | { kind: 'lines'; lines: ToolLine[] }
  | { kind: 'status'; status: VoiceStatusView }
  | { kind: 'fields'; fields: VoiceField[] };

function statusView(record: JsonRecord): VoiceStatusView | undefined {
  const state = readString(record, 'state');
  const mode = readString(record, 'mode');
  if (!state || !mode || typeof record.muted !== 'boolean') return undefined;
  const manual = readString(record, 'manual');
  const error = readString(record, 'error');
  const phase = state === 'active' ? 'active' : state === 'starting' || state === 'stopping' ? 'pending' : 'idle';
  return { state, phase, mode, muted: record.muted, ...(manual ? { manual } : {}), ...(error ? { error } : {}) };
}

function recordFields(record: JsonRecord, t?: Translate): VoiceField[] {
  return Object.entries(record).flatMap(([key, field]) => {
    const direct = simpleValue(field);
    if (direct !== undefined) return [{ key, value: direct || (t?.('voice.ui.empty', 'empty') ?? 'empty') }];
    if (Array.isArray(field))
      return [
        {
          key,
          value:
            field.length === 1
              ? (t?.('voice.ui.oneItem', '{count} item', { count: field.length }) ?? '1 item')
              : (t?.('voice.ui.items', '{count} items', { count: field.length }) ?? `${field.length} items`),
        },
      ];
    const nested = asRecord(field);
    if (!nested) return [];
    const count = Object.keys(nested).length;
    return [
      {
        key,
        value:
          count === 1
            ? (t?.('voice.ui.oneField', '{count} field', { count }) ?? '1 field')
            : (t?.('voice.ui.fields', '{count} fields', { count }) ?? `${count} fields`),
      },
    ];
  });
}

/**
 * The body of a facade card as a view model: the catalog, batch, error and
 * plain-text cases stay toned lines, a voice status becomes its own view, and
 * any other JSON record becomes a field list so no card prints raw JSON.
 */
export function voiceResultView(
  toolName: string,
  result: ToolResultView | null,
  options: VoiceRenderOptions,
  t?: Translate,
): VoiceResultView {
  const details = toolName === VOICE_NARRATE_TOOL ? undefined : payload(result);
  const known =
    !details ||
    asRecord(details.error) !== undefined ||
    (toolName === VOICE_DESCRIBE_TOOL && Array.isArray(details.tools)) ||
    (toolName === VOICE_USE_TOOL && Array.isArray(details.results));
  if (!known) {
    const status = statusView(details);
    if (status) return { kind: 'status', status };
    return { kind: 'fields', fields: recordFields(details, t) };
  }
  return { kind: 'lines', lines: voiceResultLines(toolName, result, options, t) };
}

/** The spoken text of a narrate call, normalized to one paragraph; empty when the call carried none. */
export function narrationText(args: JsonRecord): string {
  return typeof args.text === 'string' ? args.text.normalize('NFKC').replace(/\s+/gu, ' ').trim() : '';
}

/**
 * Why a failed voice call failed, without the glyph or a "failed" label: the
 * structured error's message, else the result's text. Empty when neither says.
 */
export function voiceFailureReason(result: ToolResultView | null): string {
  const details = payload(result);
  const message = readString(asRecord(details?.error), 'message');
  if (message) return message;
  return inlineText(textBlocks(result)[0] ?? '');
}

/** The body of a voice tool card: catalog, batch, narration outcome, or the plain text. */
export function voiceResultLines(
  toolName: string,
  result: ToolResultView | null,
  options: VoiceRenderOptions,
  t?: Translate,
): ToolLine[] {
  if (toolName === VOICE_NARRATE_TOOL) return narrationLines(result, options, t);
  const details = payload(result);
  const error = details ? errorLines(details, t) : undefined;
  if (error) return error;
  if (toolName === VOICE_DESCRIBE_TOOL && details && Array.isArray(details.tools)) {
    return catalogLines(details, options.expanded, t);
  }
  if (toolName === VOICE_USE_TOOL && details && Array.isArray(details.results)) {
    return batchLines(details, options.expanded, t);
  }
  return fallbackLines(result, options, t);
}
