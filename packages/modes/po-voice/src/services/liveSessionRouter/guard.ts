const scoped = new Set([
  'press',
  'focus',
  'set_value',
  'scroll',
  'perform',
  'expand',
  'collapse',
  'toggle',
  'check',
  'uncheck',
  'select',
  'scroll_to',
  'type',
]);
export function allowedComputerAction(kind: unknown) {
  return typeof kind === 'string' && scoped.has(kind);
}

/** Only the broker's observed accessibility label can identify a control. */
export function liveImpact(kind: string, action: unknown, role: unknown, label: unknown) {
  // Scrolling presses nothing, and the areas that scroll usually have no name.
  if (kind === 'scroll') return 'safe';
  if (typeof label !== 'string' || !label.trim()) return 'blocked';
  if (
    /send|post|email|publish|delete|pay|buy|purchase|auth|password|secret|install|privilege|navigate|transfer|submit|remove|erase|sudo|token|login|checkout|sign[ _-]?in|allow|permission|admin|wipe|wire|credit|subscribe|confirm|grant/i.test(
      JSON.stringify([action, role, label]),
    )
  )
    return 'high';
  if (kind === 'scroll_to') return 'safe';
  if (kind === 'focus' || kind === 'expand' || kind === 'collapse') return 'medium';
  // Even reversible state changes can press controls. Only a person can authorize them.
  return 'high';
}

export async function approvalPin(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return 'po-live-pin-v1:' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
