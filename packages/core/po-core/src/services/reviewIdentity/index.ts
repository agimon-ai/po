import type { ReviewRequest } from '../../schemas/review';
import type { ReviewBindingV1 } from '../../schemas/reviewFreshness';
import { sha256 } from '../runtimeIdentity';

// Lengths count UTF-16 code units. JSON quoting preserves even unpaired surrogates before UTF-8 encoding.
function frame(tag: string, payload: string): string {
  return tag + payload.length + ':' + payload;
}

function canonical(value: unknown): string {
  if (value === undefined) return 'u0:';
  if (value === null) return 'n0:';
  if (typeof value === 'string') return frame('s', JSON.stringify(value));
  if (typeof value === 'boolean') return frame('b', String(value));
  if (typeof value === 'number') return frame('d', Object.is(value, -0) ? '-0' : String(value));
  if (value instanceof Uint8Array) return frame('x', sha256(value));
  if (Array.isArray(value)) return frame('a', Array.from(value, canonical).join(''));
  if (
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    const entries = Object.entries(value).filter(([, item]) => typeof item !== 'function');
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return frame('o', entries.map(([key, item]) => canonical(key) + canonical(item)).join(''));
  }
  throw new TypeError('Unsupported review identity value');
}

export function computeReviewContentHash(content: ReviewRequest['content']): string {
  const { text, inserted, structure, images } = content;
  return sha256(
    'review-content-v1:' +
      canonical({
        text,
        inserted,
        structure,
        images: images?.map(({ data, mimeType }) => ({
          mimeType,
          bytes: Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
        })),
      }),
  );
}

const telemetry: readonly string[] = ['traceId', 'correlationId', 'callbacks', 'attempts', 'modelAttempts'];

export function computeReviewDigest(input: Readonly<Record<string, unknown>>): string {
  const fields = Object.fromEntries(Object.entries(input).filter(([key]) => !telemetry.includes(key)));
  return sha256('review-digest-v1:' + canonical(fields));
}

export function hashReviewTarget(key: string): string {
  return sha256('review-target-v1:' + canonical(key));
}

const labels = ['owner', 'purpose', 'policyRevision'];
const hashes = ['targetHash', 'contentHash', 'reviewDigest'];

export function validateReviewBinding(value: unknown): value is ReviewBindingV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  const keys = Object.keys(fields);
  return (
    keys.length === 7 &&
    keys.includes('version') &&
    fields.version === 1 &&
    labels.every((key) => keys.includes(key) && typeof fields[key] === 'string' && fields[key].trim() !== '') &&
    hashes.every((key) => keys.includes(key) && typeof fields[key] === 'string' && /^[a-f0-9]{64}$/.test(fields[key]))
  );
}

export function buildReviewBinding(input: Omit<ReviewBindingV1, 'version'>): ReviewBindingV1 {
  const binding = { ...input, version: 1 as const };
  if (!validateReviewBinding(binding)) throw new TypeError('Invalid review binding');
  return binding;
}
