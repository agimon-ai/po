import type { DocumentFragment } from '../../../../../types/structuredDocuments';
import { AUTHOR_GRID_SIZE, parseAuthorGridCell } from './authorGridCells';
import { nativeAuthorTextRange, type AuthorNoteInput } from './authorNotes';
import type { AuthorTrustedTool, AuthorViewportSnapshot } from './authorViewportTypes';

export interface NativeAuthorGridSnapshot {
  sessionId: string;
  documentPath: string;
  alias: string;
  /** Client snapshot identity only, not a server document revision. */
  generation: number;
  sourceSha256: string;
  kind: 'image' | 'text' | 'structured';
  geometryToken: string;
  snapshotId: string;
  viewport: AuthorViewportSnapshot;
  sourceText?: string;
  fragments?: readonly DocumentFragment[];
  /** Visible target bounds in viewport layout units, after scrolling and zoom. */
  targets?: readonly {
    bounds: { x: number; y: number; width: number; height: number };
    textRange?: NonNullable<AuthorNoteInput['textRange']>;
    fragmentId?: string;
  }[];
  naturalWidth?: number;
  naturalHeight?: number;
}

/** Resolve feedback only. The caller must read the current document snapshot at call time. */
export function resolveNativeAuthorGridNote(
  snapshot: NativeAuthorGridSnapshot | undefined,
  input: unknown,
): AuthorNoteInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid native grid input.');
  const value = input as Record<string, unknown>;
  const keys = ['cell', 'geometryToken', 'expectedGeneration', 'expectedSourceSha256', 'instruction'];
  if (
    Object.keys(value).some((key) => !keys.includes(key)) ||
    typeof value.cell !== 'string' ||
    value.cell.length > 16 ||
    typeof value.geometryToken !== 'string' ||
    !value.geometryToken.trim() ||
    value.geometryToken.length > 256 ||
    typeof value.expectedGeneration !== 'number' ||
    !Number.isSafeInteger(value.expectedGeneration) ||
    value.expectedGeneration < 0 ||
    typeof value.expectedSourceSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.expectedSourceSha256) ||
    typeof value.instruction !== 'string' ||
    !value.instruction.trim() ||
    value.instruction.length > 1000
  )
    throw new Error('Invalid native grid input.');
  const parsed = parseAuthorGridCell(value.cell);
  if (
    !snapshot ||
    snapshot.geometryToken !== value.geometryToken ||
    snapshot.generation !== value.expectedGeneration ||
    snapshot.sourceSha256 !== value.expectedSourceSha256
  )
    throw new Error('STALE_GRID: Describe the current native grid again.');
  if (!['image', 'text', 'structured'].includes(snapshot.kind)) throw new Error('Unsupported native grid document.');
  if (!snapshot.snapshotId?.trim() || snapshot.snapshotId.length > 256)
    throw new Error('Invalid native grid snapshot.');
  const { width, height } = snapshot.viewport;
  if (![width, height].every((n) => Number.isFinite(n) && n > 0)) throw new Error('Native grid layout is not ready.');
  const x = (parsed.column + 0.5) / AUTHOR_GRID_SIZE;
  const y = (parsed.row + 0.5) / AUTHOR_GRID_SIZE;
  const center = { x: x * width, y: y * height };
  const note: AuthorNoteInput = {
    x,
    y,
    text: value.instruction.trim(),
    sourceSha256: snapshot.sourceSha256,
    voiceGrid: { cell: parsed.cell, geometryToken: snapshot.geometryToken, snapshotId: snapshot.snapshotId },
  };
  if (snapshot.kind === 'image') {
    const { zoom, originX, originY } = snapshot.viewport;
    const { naturalWidth, naturalHeight } = snapshot;
    if (
      ![zoom, naturalWidth, naturalHeight].every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0) ||
      typeof originX !== 'number' ||
      !Number.isFinite(originX) ||
      typeof originY !== 'number' ||
      !Number.isFinite(originY)
    )
      throw new Error('Native image layout is not ready.');
    note.x = (center.x - originX) / (zoom! * width);
    note.y = (center.y - originY) / (zoom! * height);
    if (![note.x, note.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1))
      throw new Error('Grid cell is outside the image.');
    return note;
  }
  if (!snapshot.targets?.length) throw new Error('Native grid measured layout is missing.');
  const targets = snapshot.targets.filter(({ bounds: b }) => {
    if (![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.width <= 0 || b.height <= 0)
      throw new Error('Invalid native target layout.');
    return center.x >= b.x && center.x <= b.x + b.width && center.y >= b.y && center.y <= b.y + b.height;
  });
  if (targets.length !== 1) throw new Error('AMBIGUOUS_GRID: Expected exactly one visible native target.');
  const target = targets[0]!;
  if (snapshot.kind === 'text') {
    if (
      target.fragmentId !== undefined ||
      !target.textRange ||
      snapshot.sourceText === undefined ||
      !nativeAuthorTextRange(snapshot.sourceText, target.textRange)
    )
      throw new Error('Invalid canonical native text target.');
    note.textRange = { ...target.textRange };
  } else {
    if (
      target.textRange !== undefined ||
      !target.fragmentId ||
      snapshot.fragments?.filter((fragment) => fragment.id === target.fragmentId && !!fragment.location).length !== 1
    )
      throw new Error('Invalid canonical native fragment target.');
    note.fragmentId = target.fragmentId;
  }
  return note;
}

/** Feedback-only tools. The parent callback rechecks lifecycle, session, notes and busy fences. */
export function nativeAuthorGridTools(
  read: () => NativeAuthorGridSnapshot | undefined,
  add: (note: AuthorNoteInput, snapshot: NativeAuthorGridSnapshot) => void,
): readonly AuthorTrustedTool[] {
  const properties = {
    cell: { type: 'string', minLength: 1, maxLength: 16, pattern: '^[A-Ha-h][1-8]$' },
    geometryToken: { type: 'string', minLength: 1, maxLength: 256 },
    expectedGeneration: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    expectedSourceSha256: { type: 'string', pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 },
  };
  return [
    {
      name: 'author_describe_grid',
      description:
        'Describe the loaded native feedback-only grid. Generation is client identity, not server revision. No edits, crop, save or apply.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async execute(input, signal) {
        signal.throwIfAborted();
        const snapshot = read();
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length)
          throw new Error('Invalid native grid input.');
        if (!snapshot) throw new Error('STALE_GRID: No loaded native grid.');
        return {
          snapshotId: snapshot.snapshotId,
          sessionId: snapshot.sessionId,
          documentPath: snapshot.documentPath,
          alias: snapshot.alias,
          generation: snapshot.generation,
          sourceSha256: snapshot.sourceSha256,
          geometryToken: snapshot.geometryToken,
          viewport: { ...snapshot.viewport },
          columns: 'ABCDEFGH'.split(''),
          rows: [1, 2, 3, 4, 5, 6, 7, 8],
          feedbackOnly: true,
          generationMeaning: 'Client snapshot identity, not a server document revision.',
        };
      },
    },
    ...(['author_resolve_grid_cell', 'author_add_grid_note'] as const).map((name): AuthorTrustedTool => ({
      name,
      description:
        name === 'author_resolve_grid_cell'
          ? 'Resolve a feedback-only source target without adding a note. No edits, crop, save or apply.'
          : 'Add a feedback-only note to the loaded source target. No edits, crop, save or apply.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties:
          name === 'author_add_grid_note'
            ? { ...properties, instruction: { type: 'string', minLength: 1, maxLength: 1000 } }
            : properties,
        required: [...Object.keys(properties), ...(name === 'author_add_grid_note' ? ['instruction'] : [])],
      },
      async execute(input, signal) {
        signal.throwIfAborted();
        const snapshot = read();
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid native grid input.');
        if (name === 'author_resolve_grid_cell' && Object.keys(input).some((key) => !Object.hasOwn(properties, key)))
          throw new Error('Invalid native grid input.');
        const note = resolveNativeAuthorGridNote(
          snapshot,
          name === 'author_resolve_grid_cell' ? { ...input, instruction: 'Private unused resolve instruction' } : input,
        );
        if (!snapshot) throw new Error('STALE_GRID: No loaded native grid.');
        const { text: _text, ...target } = note;
        const range = note.textRange && nativeAuthorTextRange(snapshot.sourceText!, note.textRange);
        const fragment = note.fragmentId ? snapshot.fragments?.find((item) => item.id === note.fragmentId) : undefined;
        const result = {
          ...target,
          ...(range
            ? { quote: snapshot.sourceText!.slice(range.startOffset, range.endOffset), location: { ...range } }
            : {}),
          ...(fragment ? { quote: fragment.text, location: fragment.location } : {}),
        };
        if (name === 'author_add_grid_note') {
          if (read() !== snapshot) throw new Error('STALE_GRID: Describe the current native grid again.');
          signal.throwIfAborted();
          add(note, snapshot);
        }
        return result;
      },
    })),
  ];
}
