/**
 * The editor's colours, as plain data.
 *
 * Every value is a CSS custom property rather than a resolved colour, which is
 * what lets a theme swap recolour a mounted editor by rewriting `:root`
 * instead of tearing the editor down and rebuilding it. It is also why this is
 * data and not a built CodeMirror extension: nothing here imports an editor,
 * so a caller pays for the styles only inside the chunk that draws them.
 */

/** The chrome: the surface, the gutter, the cursor, the selection, and the search panel. */
export const PO_EDITOR_STYLES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  '&': {
    color: 'var(--po-text)',
    backgroundColor: 'var(--po-deep)',
    fontSize: '12px',
    height: '100%',
  },
  '.cm-scroller': {
    fontFamily: 'var(--po-font-mono)',
    lineHeight: '1.5',
  },
  '.cm-content': {
    caretColor: 'var(--po-blue)',
    padding: '8px 0',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--po-blue)',
    borderLeftWidth: '2px',
  },
  // CodeMirror draws its own selection layer when the editor has focus and
  // leans on the native one when it does not, so both need saying or a
  // selection vanishes the moment a reader clicks the comment box.
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'var(--po-selected)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--po-deep)',
    color: 'var(--po-faint)',
    borderRight: '1px solid var(--po-border-soft)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--po-panel)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--po-panel)',
    color: 'var(--po-dim)',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--po-panel)',
    border: '1px solid var(--po-border)',
    color: 'var(--po-dim)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--po-tint-yellow)',
    outline: '1px solid var(--po-edge-yellow)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--po-tint-orange)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'var(--po-tint-blue)',
  },
  '.cm-closed-tone': {
    backgroundColor: 'var(--po-tint-green)',
    textDecoration: 'line-through',
    textDecorationColor: 'var(--po-edge-green)',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'var(--po-tint-green)',
    outline: '1px solid var(--po-edge-green)',
  },
  '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': {
    backgroundColor: 'var(--po-tint-red)',
  },
  // Search and replace chrome reads as UI; only what is typed into it is literal.
  '.cm-panels': {
    backgroundColor: 'var(--po-panel)',
    color: 'var(--po-text)',
    fontFamily: 'var(--font-sans)',
    fontSize: '12px',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--po-border)',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--po-border)',
  },
  '.cm-panel input, .cm-panel button, .cm-panel select': {
    backgroundColor: 'var(--po-deep)',
    color: 'var(--po-text)',
    border: '1px solid var(--po-border)',
    borderRadius: '2px',
    fontSize: '12px',
  },
  '.cm-panel input': {
    fontFamily: 'var(--po-font-mono)',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--po-panel)',
    border: '1px solid var(--po-border)',
    color: 'var(--po-text)',
  },
};

/**
 * The syntax colours, named by what they mark rather than by tag, so the
 * pairing with Lezer's tags stays next to the editor that imports them and
 * this table can be read as a palette.
 */
export const PO_SYNTAX_STYLES = {
  comment: { color: 'var(--po-faint)', fontStyle: 'italic' },
  keyword: { color: 'var(--po-magenta)' },
  constant: { color: 'var(--po-violet)' },
  literal: { color: 'var(--po-orange)' },
  string: { color: 'var(--po-green)' },
  regexp: { color: 'var(--po-teal)' },
  operator: { color: 'var(--po-blue)' },
  punctuation: { color: 'var(--po-dim)' },
  variable: { color: 'var(--po-text)' },
  property: { color: 'var(--po-cyan)' },
  callable: { color: 'var(--po-blue)' },
  type: { color: 'var(--po-yellow)' },
  tag: { color: 'var(--po-red)' },
  attribute: { color: 'var(--po-yellow)' },
  meta: { color: 'var(--po-faint)' },
  heading: { color: 'var(--po-hi)', fontWeight: 'bold' },
  link: { color: 'var(--po-cyan)', textDecoration: 'underline' },
  emphasis: { fontStyle: 'italic' },
  strong: { fontWeight: 'bold' },
  strikethrough: { textDecoration: 'line-through' },
  invalid: { color: 'var(--po-red)' },
} as const;
