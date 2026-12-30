import type { FilesItemView } from '../../../../../types/webFiles';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isItem(value: unknown): value is FilesItemView {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    typeof value.relPath === 'string' &&
    typeof value.tool === 'string' &&
    typeof value.at === 'number' &&
    typeof value.count === 'number'
  );
}

export interface FilesPayload {
  items: FilesItemView[];
}

/** The shared wire gate for browser and native stores. */
export function parseFilesPayload(input: unknown): FilesPayload | null {
  if (!isRecord(input) || !Array.isArray(input.items)) return null;
  return { items: input.items.filter(isItem) };
}
