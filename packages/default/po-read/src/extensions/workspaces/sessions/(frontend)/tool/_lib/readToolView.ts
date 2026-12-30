// Imports nothing at runtime: the web and native cards share it, and the native
// bundle may not load the web component library.

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export interface ReadCallView {
  readonly path: string;
  /** `from N` and `N lines`, as the TUI's call heading lists them. */
  readonly details: readonly string[];
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** What the read call heading shows: the path, then the offset and limit when given. */
export function readCallView(args: Readonly<Record<string, unknown>>, t?: Translate): ReadCallView {
  const offset = optionalNumber(args.offset);
  const limit = optionalNumber(args.limit);
  return {
    path: typeof args.path === 'string' ? args.path : '',
    details: [
      offset === undefined ? undefined : (t?.('read.ui.fromLine', 'from {line}', { line: offset }) ?? `from ${offset}`),
      limit === undefined ? undefined : (t?.('read.ui.lines', '{count} lines', { count: limit }) ?? `${limit} lines`),
    ].filter((value): value is string => value !== undefined && value.length > 0),
  };
}

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The image blocks a read returned, limited to the formats both cards can draw. */
export function resultImages(content: readonly unknown[]): Array<{ data: string; mimeType: string }> {
  return content.flatMap((block) => {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return [];
    const value = block as Record<string, unknown>;
    return value.type === 'image' &&
      typeof value.data === 'string' &&
      typeof value.mimeType === 'string' &&
      IMAGE_MIME_TYPES.has(value.mimeType)
      ? [{ data: value.data, mimeType: value.mimeType }]
      : [];
  });
}
