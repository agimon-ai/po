// @scaffold-generated
import type { SecretRedactionStream } from './type';

const REDACTED = '[redacted]';

/** Raw, JSON-escaped and URL-encoded forms of every non-empty value. */
function secretForms(secrets: Iterable<string>): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    forms.add(secret);
    forms.add(JSON.stringify(secret).slice(1, -1));
    forms.add(encodeURIComponent(secret));
  }
  return [...forms];
}

/** Marks every occurrence of every form, so overlapping secrets cannot leave fragments behind. */
function coverage(value: string, forms: readonly string[]): Uint8Array {
  const covered = new Uint8Array(value.length);
  for (const form of forms)
    for (let index = value.indexOf(form); index !== -1; index = value.indexOf(form, index + 1))
      covered.fill(1, index, index + form.length);
  return covered;
}

function render(value: string, covered: Uint8Array, end: number): string {
  let safe = '';
  let start = 0;
  for (let index = 0; index <= end; index++) {
    if (index < end && covered[index] === covered[start]) continue;
    if (index > start) safe += covered[start] ? REDACTED : value.slice(start, index);
    start = index;
  }
  return safe;
}

function redactText(value: string, forms: readonly string[]): string {
  return forms.length === 0 ? value : render(value, coverage(value, forms), value.length);
}

function redactValue(value: unknown, forms: readonly string[]): unknown {
  if (typeof value === 'string') return redactText(value, forms);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, forms));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [redactText(key, forms), redactValue(entry, forms)]),
    );
  }
  return value;
}

/** Deeply redacts strings and object keys. Non-plain objects become plain records. */
export function redactSecrets<T>(value: T, secrets: Iterable<string>): T {
  return redactValue(value, secretForms(secrets)) as T;
}

export function createSecretRedactionStream(secrets: Iterable<string>): SecretRedactionStream {
  const forms = secretForms(secrets);
  // A secret not yet complete must start within the last `hold` characters of the buffer.
  const hold = Math.max(0, ...forms.map((form) => form.length - 1));
  let buffer = '';
  return {
    write(chunk) {
      buffer += chunk;
      const covered = coverage(buffer, forms);
      let end = Math.max(0, buffer.length - hold);
      // Never split a completed match: hold back the whole run that crosses the boundary.
      while (end > 0 && end < buffer.length && covered[end] && covered[end - 1]) end--;
      const safe = render(buffer, covered, end);
      buffer = buffer.slice(end);
      return safe;
    },
    flush() {
      const safe = redactText(buffer, forms);
      buffer = '';
      return safe;
    },
  };
}
