import { currentLiveRetention } from '@agimon-ai/po-browse-tool';
import type { PoCodemodeOperation } from '@agimon-ai/po-core/codemode';
import { Reconciler, fingerprint } from '@agimon-ai/po-reconcile';
import { Cause, Effect } from 'effect';

import { runProvider } from '../browseRuntime';
import type { FormField, FormInput, InspectedField } from './type';

/** Text fields whose input can carry field facts to operation hooks. Never inspect password text. */
const TEXT_INPUT_TYPES: readonly string[] = Object.freeze(['text', 'email', 'search', 'url', 'tel']);
const FIELD_KEYS = ['inputType', 'role', 'label', 'name', 'placeholder'] as const;
const MAX_FIELD_HINTS = 100;

/** Hints can disappear once an editor contains text, so they are not part of its identity. */
function hintKey(inspected: InspectedField, path: string): string | undefined {
  const facts = inspected.field;
  // Anonymous editors need a position to keep different fields on the same page apart.
  const position = !facts.name && !facts.labelText ? inspected.rect : undefined;
  if (position === null) return undefined;
  return JSON.stringify([
    facts.frameOrigin,
    path,
    inspected.tagName,
    inspected.role,
    facts.inputType,
    facts.name,
    facts.labelText,
    position ? [position.x, position.y] : undefined,
  ]);
}

function placeholderOf(inspected: InspectedField, path: string, hints: Map<string, string>): string | undefined {
  if (inspected.placeholder) return inspected.placeholder;
  const key = hintKey(inspected, path);
  const hint = inspected.field.hintText?.slice(0, 200);
  if (hint) {
    if (key !== undefined) {
      hints.delete(key);
      hints.set(key, hint);
      if (hints.size > MAX_FIELD_HINTS) hints.delete(hints.keys().next().value!);
    }
    return hint;
  }
  return key === undefined ? undefined : hints.get(key);
}

function fieldOf(inspected: InspectedField, placeholder: string | undefined): FormField | undefined {
  const facts = inspected.field;
  const kind = facts.contentEditable
    ? 'richtext'
    : inspected.tagName === 'textarea'
      ? 'textarea'
      : inspected.tagName === 'input' && TEXT_INPUT_TYPES.includes(facts.inputType ?? 'text')
        ? 'text'
        : undefined;
  if (kind === undefined) return undefined;
  return {
    kind,
    ...(facts.inputType ? { inputType: facts.inputType } : {}),
    ...(inspected.role ? { role: inspected.role } : {}),
    ...(facts.labelText ? { label: facts.labelText } : {}),
    ...(facts.name ? { name: facts.name } : {}),
    ...(placeholder ? { placeholder } : {}),
  };
}

function currentText(inspected: InspectedField): string {
  return (inspected.field.contentEditable ? inspected.field.editableText : inspected.value) ?? '';
}

/** The field's text once the input lands: `fill` replaces it, `type` inserts at the caret. */
export function resultingText(action: 'fill' | 'type', inspected: InspectedField, value: string): string {
  if (action === 'fill') return value;
  const current = currentText(inspected);
  // ponytail: the caret is the page's selection before input; a click-to-focus can move it. Read it after focus to be exact.
  const start = Math.min(inspected.field.selection?.start ?? current.length, current.length);
  const end = Math.min(inspected.field.selection?.end ?? start, current.length);
  return `${current.slice(0, start)}${value}${current.slice(end)}`;
}

/** Hold only fingerprints across review. Do not inspect secrets or publish prior text to hooks. */
export function targetGuard(before: InspectedField, typing: boolean) {
  const engine = new Reconciler();
  function observe(target: InspectedField) {
    const facts = target.field;
    const editable = facts.contentEditable || ['input', 'textarea'].includes(target.tagName);
    const identity = [
      facts.frameOrigin,
      facts.ref,
      target.tagName,
      facts.inputType,
      facts.name,
      facts.labelText,
      target.role,
      target.placeholder,
      target.enabled,
      editable ? undefined : target.accessibleName,
      !facts.ref && !facts.name && !facts.labelText ? target.rect : undefined,
    ];
    const state =
      facts.inputType === 'password'
        ? null
        : [currentText(target), facts.outline, typing ? facts.selection : undefined];
    return engine.observe(
      new Map([
        ['identity', fingerprint(identity)],
        ['state', fingerprint(state)],
      ]),
    );
  }
  const base = observe(before);
  return (now: InspectedField | undefined, exact: boolean) => {
    if (!now) {
      engine.observe(new Map());
      return false;
    }
    observe(now);
    if (exact && (before.field.textTruncated || now.field.textTruncated)) return false;
    return (
      engine.check(
        { id: 'review', actor: 'browser', intent: 0, base, reads: ['identity'], writes: exact ? ['state'] : [] },
        0,
      ) === 'ready'
    );
  };
}

function pathOf(origin: string, pageUrl: string | undefined): string {
  if (!pageUrl) return '/';
  try {
    const url = new URL(pageUrl);
    // A field in a cross-origin frame does not share the page's path.
    return url.origin === origin ? url.pathname : '/';
  } catch {
    // An unparseable page URL leaves only the origin to match rules on.
    return '/';
  }
}

/** The facts review rules match on: `origin`, `path`, `action` and `field.*`. */
function factsOf(action: string, origin: string, path: string, field: FormField): Record<string, string> {
  const facts: Record<string, string> = { action, origin, path, 'field.kind': field.kind };
  for (const key of FIELD_KEYS) if (field[key] !== undefined) facts[`field.${key}`] = field[key];
  return facts;
}

/** Build the input operation for plugin hooks. Passwords, non-text inputs and unreadable targets have no field event. */
export async function formOperation(input: FormInput): Promise<PoCodemodeOperation | undefined> {
  const live = currentLiveRetention() !== undefined;
  const before = await input.inspect();
  const origin = before?.field.frameOrigin;
  if (before === undefined || !origin) return undefined;
  const path = pathOf(origin, input.pageUrl);
  const hints = input.fieldHints ?? new Map<string, string>();
  // Frame facts may use '/', but hint memory must still stay on the embedding page's path.
  const hintPath = input.pageUrl?.split(/[?#]/)[0] ?? path;
  const placeholder = placeholderOf(before, hintPath, hints);
  const field = fieldOf(before, placeholder);
  if (field === undefined) return undefined;
  const text = resultingText(input.action, before, input.value);
  const valid = targetGuard(before, input.action === 'type');
  return {
    name: `browser.${input.action}`,
    args: [input.value],
    facts: {
      ...factsOf(input.action, origin, path, field),
      ...(input.pageId ? { pageId: input.pageId } : {}),
      ...(before.field.ref ? { 'target.ref': before.field.ref } : {}),
    },
    content: { text, ...(input.action === 'type' ? { inserted: input.value } : {}) },
    async recheck(exact) {
      const now = await input.inspect();
      if (!valid(now, exact) || !now || placeholderOf(now, hintPath, hints) !== placeholder) return false;
      return !exact || resultingText(input.action, now, input.value) === text;
    },
    capture() {
      if (live || currentLiveRetention() !== undefined) return Promise.resolve(undefined);
      return runProvider(
        Effect.gen(function* () {
          const after = yield* Effect.tryPromise({
            try: () => input.inspect(),
            catch: (cause) => new Cause.UnknownError(cause),
          });
          const afterField = after === undefined ? undefined : fieldOf(after, placeholderOf(after, hintPath, hints));
          if (after === undefined || afterField === undefined) return undefined;
          const missing: string[] = [];
          const take = (label: string, shoot: () => Promise<{ data: string; mimeType: string }>) =>
            Effect.tryPromise({ try: shoot, catch: (cause) => new Cause.UnknownError(cause) }).pipe(
              Effect.catch(({ cause: error }) => {
                // Hooks still receive text and structure when a screenshot cannot be taken.
                missing.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
                return Effect.undefined;
              }),
            );
          // The field crop shows the draft; the visible area shows what it replies to.
          const field = yield* take('field', () => input.screenshot(after));
          const page = yield* take('page', () => input.pageScreenshot());
          const images = [field, page].filter((image) => image !== undefined);
          return {
            facts: factsOf(input.action, origin, path, afterField),
            content: {
              text: currentText(after),
              structure: after.field.outline ?? '(no block structure found)',
              ...(images.length ? { images } : {}),
            },
            ...(missing.length ? { missing: missing.join('; ') } : {}),
          };
        }),
        input.signal,
      );
    },
    evidence: () =>
      live || currentLiveRetention() !== undefined
        ? Promise.resolve({ artifacts: [], unavailable: true })
        : input.evidence(),
  };
}
