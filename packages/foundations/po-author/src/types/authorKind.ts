import type { StructuredDocumentFormat } from './structuredDocuments';

/** The built-in canvas kinds, read from a path alone so the server and the browser agree. */
export type AuthorDocumentKind =
  | 'text'
  | 'markdown'
  | 'slides'
  | 'csv'
  | 'pptx'
  | 'xlsx'
  | 'image'
  | 'video'
  | 'pdf'
  | 'story-preview'
  | 'html'
  | 'opaque';

const IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp']);
const VIDEO_EXTENSIONS = new Set(['m4v', 'mov', 'mp4', 'webm']);
const TEXT_EXTENSIONS = new Set([
  'txt',
  'log',
  'json',
  'jsonl',
  'ndjson',
  'yaml',
  'yml',
  'xml',
  'css',
  'js',
  'ts',
  'tsx',
  'jsx',
]);

export function structuredFormat(path: string): StructuredDocumentFormat | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith('.slides.md')) return 'markdown-slides';
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.pptx')) return 'pptx';
  if (lower.endsWith('.xlsx')) return 'xlsx';
  return undefined;
}

/** A Mermaid source file: edited as text, previewed as the diagram it draws. */
export function isMermaidPath(path: string): boolean {
  return /\.(?:mmd|mermaid)$/iu.test(path);
}

export function authorKindForPath(path: string): AuthorDocumentKind {
  const lower = path.toLowerCase();
  if (/\.stories\.(?:js|jsx|ts|tsx)$/u.test(lower)) return 'story-preview';
  const format = structuredFormat(path);
  if (format === 'markdown-slides') return 'slides';
  if (format !== undefined) return format;
  const extension = lower.split('.').at(-1) ?? '';
  if (extension === 'md' || isMermaidPath(lower)) return 'markdown';
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (extension === 'pdf') return 'pdf';
  if (extension === 'html' || extension === 'htm') return 'html';
  if (TEXT_EXTENSIONS.has(extension)) return 'text';
  return 'opaque';
}
