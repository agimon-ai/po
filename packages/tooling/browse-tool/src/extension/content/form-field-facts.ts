/// <reference lib="dom" />

/** What form review needs to know about a field. Never carries a password field's text. */
export interface FormFieldFacts {
  inputType: string | null;
  contentEditable: boolean;
  name: string | null;
  /** From <label>, aria-label or aria-labelledby only, never from the field's own text. */
  labelText: string | null;
  /** A bounded aria-placeholder or aria-describedby hint, never the field's own text. */
  hintText: string | null;
  /** The origin of the frame that holds the field. */
  frameOrigin: string | null;
  /** A contenteditable field's text; inputs and textareas report it as `value`. */
  editableText: string | null;
  textTruncated?: boolean;
  ref?: string;
  /** The caret or selection within the field's text, when the page has one there. */
  selection: { start: number; end: number } | null;
  /** A bounded outline of a rich-text editor's blocks and marks. */
  outline: string | null;
  /** The field's box in the top page's viewport, in CSS pixels. Null inside a cross-origin frame. */
  topRect: { x: number; y: number; width: number; height: number } | null;
}

/**
 * Self-contained: Playwright serializes it into the page, and the extension content script calls it directly.
 * Nothing outside this function body may be referenced.
 */
export function formFieldFacts(element: Element, markRef?: string): FormFieldFacts {
  const maxText = 65536;
  const maxOutlineLines = 200;
  const clean = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
  const html = element as HTMLElement;
  const inputType = element instanceof HTMLInputElement ? (element.type || 'text').toLowerCase() : null;
  const contentEditable = html.isContentEditable === true;
  const doc = element.ownerDocument;

  let labelText: string | null = null;
  const ariaLabel = element.getAttribute('aria-label');
  const labelledBy = element.getAttribute('aria-labelledby');
  if (ariaLabel) labelText = clean(ariaLabel);
  else if (labelledBy)
    labelText =
      labelledBy
        .split(/\s+/)
        .map((id) => clean(doc.getElementById(id)?.textContent))
        .filter(Boolean)
        .join(' ') || null;
  if (!labelText && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement))
    labelText = clean(element.labels?.[0]?.textContent) || null;
  if (!labelText) labelText = clean(element.closest('label')?.textContent) || null;

  const hintText =
    (
      clean(element.getAttribute('aria-placeholder')) ||
      (element.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .map((id) => clean(doc.getElementById(id)?.textContent))
        .filter(Boolean)
        .join(' ')
    ).slice(0, 200) || null;

  let editableText: string | null = null;
  let textTruncated = false;
  let selection: { start: number; end: number } | null = null;
  if (inputType !== 'password' && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
    // Inputs without a selection API (email, number) report null here.
    const start = element.selectionStart;
    const end = element.selectionEnd;
    if (start !== null && end !== null) selection = { start, end };
  } else if (contentEditable) {
    const all = doc.createRange();
    all.selectNodeContents(element);
    const text = all.toString();
    textTruncated = text.length > maxText;
    editableText = text.slice(0, maxText);
    const current = doc.getSelection();
    const range = current && current.rangeCount > 0 ? current.getRangeAt(0) : null;
    if (range && element.contains(range.startContainer) && element.contains(range.endContainer)) {
      const before = doc.createRange();
      before.selectNodeContents(element);
      before.setEnd(range.startContainer, range.startOffset);
      const start = before.toString().length;
      selection = { start, end: start + range.toString().length };
    }
  }

  let outline: string | null = null;
  if (contentEditable) {
    // Editors such as BlockNote tag each block; plain contenteditable falls back to HTML block elements.
    const tagged = element.querySelectorAll('[data-content-type]');
    const blocks = tagged.length > 0 ? tagged : element.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,table');
    const lines: string[] = [];
    for (const block of Array.from(blocks).slice(0, maxOutlineLines)) {
      const type = block.getAttribute('data-content-type') ?? block.tagName.toLowerCase();
      const level = block.getAttribute('data-level');
      const marks = [
        ['bold', 'strong,b'],
        ['italic', 'em,i'],
        ['code', 'code'],
        ['link', 'a[href]'],
        ['underline', 'u'],
        ['strike', 's,del'],
      ]
        .filter(([, selector]) => block.querySelector(selector as string) !== null)
        .map(([mark]) => mark);
      lines.push(
        `${type}${level ? ` ${level}` : ''}${marks.length ? ` [${marks.join(',')}]` : ''}: ${clean(block.textContent).slice(0, 120)}`,
      );
    }
    outline = lines.join('\n').slice(0, 16384) || null;
  }

  // A frame's own viewport is offset by its frame element in the parent; a cross-origin parent hides it.
  const box = element.getBoundingClientRect();
  let topRect: FormFieldFacts['topRect'] = { x: box.x, y: box.y, width: box.width, height: box.height };
  let view = doc.defaultView;
  while (topRect && view && view !== view.top) {
    const frame = view.frameElement;
    if (!frame) topRect = null;
    else {
      const offset = frame.getBoundingClientRect();
      topRect = { ...topRect, x: topRect.x + offset.x + frame.clientLeft, y: topRect.y + offset.y + frame.clientTop };
      view = frame.ownerDocument.defaultView;
    }
  }

  // A ref is a locator hint, not proof that the page has not replaced or modified the element.
  let ref: string | undefined;
  if (markRef && inputType !== 'password') {
    const previous = element.getAttribute('data-po-ref');
    ref = previous && /^[a-f0-9-]{36}$/.test(previous) ? previous : markRef;
    if (ref !== previous) element.setAttribute('data-po-ref', ref);
  }
  return {
    ...(ref ? { ref } : {}),
    ...(textTruncated ? { textTruncated } : {}),
    inputType,
    contentEditable,
    name: element.getAttribute('name'),
    labelText,
    hintText,
    frameOrigin: doc.defaultView?.location.origin ?? null,
    editableText,
    selection,
    outline,
    topRect,
  };
}

/** The parts of an inspected element that `formFieldFacts` leaves out. Never carries a password field's value. */
export interface FieldBasics {
  tagName: string;
  role: string;
  accessibleName?: string;
  placeholder: string | null;
  value: string | null;
}

/** Self-contained, like `formFieldFacts`. Roles follow `browser_inspect_element` for the fields form review reads. */
export function fieldBasics(element: Element): FieldBasics {
  const tagName = element.tagName.toLowerCase();
  const type = element instanceof HTMLInputElement ? (element.type || 'text').toLowerCase() : '';
  const implicit =
    tagName === 'button' || ['button', 'submit', 'reset', 'image'].includes(type)
      ? 'button'
      : tagName === 'textarea' || tagName === 'input'
        ? type === 'search'
          ? 'searchbox'
          : 'textbox'
        : 'none';
  const role = element.getAttribute('role') ?? implicit;
  return {
    tagName,
    role,
    accessibleName:
      role === 'button' ? (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) : undefined,
    placeholder: element.getAttribute('placeholder'),
    value:
      (element instanceof HTMLInputElement && type !== 'password') || element instanceof HTMLTextAreaElement
        ? element.value
        : null,
  };
}

/**
 * Self-contained, for `frame.evaluateHandle`: the element that has keyboard focus in this frame, through open shadow
 * roots, or null when another frame has it. The top frame answers without `hasFocus()`, which a background page lacks.
 */
export function focusedElement(): Element | null {
  if (window !== window.top && !document.hasFocus()) return null;
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (!active || active === document.body || active.tagName === 'IFRAME' || active.tagName === 'FRAME') return null;
  return active;
}
