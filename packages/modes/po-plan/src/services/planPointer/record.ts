import type { Path } from 'effect';

import type { PlanPointerRecord } from '../../types/planApi';
export const MAX_POINTER_BYTES = 16 * 1024;
export function decodePointer(path: Path.Path, bytes: Uint8Array): PlanPointerRecord | undefined {
  if (bytes.length > MAX_POINTER_BYTES) return undefined;
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const { path: planPath, title, writtenAt, planId } = parsed as Record<string, unknown>;
  if (typeof planPath !== 'string' || !path.isAbsolute(planPath)) return undefined;
  if (typeof title !== 'string' || typeof writtenAt !== 'string') return undefined;
  return { path: planPath, title, writtenAt, ...(typeof planId === 'string' ? { planId } : {}) };
}
export function encodePointer(record: PlanPointerRecord) {
  const content = JSON.stringify(record);
  if (new TextEncoder().encode(content).byteLength > MAX_POINTER_BYTES)
    throw new Error('The plan pointer is too large.');
  return content;
}
