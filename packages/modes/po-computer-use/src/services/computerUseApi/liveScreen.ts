import type { LiveScreen } from '@agimon-ai/po-core/liveDesktop';

function fields(value: unknown) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
export function fingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}
export function position(value: unknown) {
  const box = fields(value);
  if (!box) return;
  const { x, y, width, height } = box;
  if (![x, y, width, height].every(Number.isFinite) || Number(width) <= 0 || Number(height) <= 0) return;
  return { x: Number(x), y: Number(y), width: Number(width), height: Number(height) };
}
export function visible(node: Record<string, unknown> | undefined) {
  return node?.secure === false && typeof node.role === 'string' && !/secure|password/iu.test(node.role);
}
/** Copy only the documented v11 fields. Never expose AX identity or arbitrary host metadata. */
export function screenResult(raw: unknown, image: boolean): LiveScreen {
  const input = fields(raw);
  if (
    !input ||
    typeof input.snapshotId !== 'string' ||
    !input.snapshotId ||
    !Number.isSafeInteger(input.observedAt) ||
    Number(input.observedAt) <= 0 ||
    !Array.isArray(input.elements)
  )
    throw new Error('Invalid Live screen.');
  const result: LiveScreen = {
    revision: input.snapshotId,
    observedAt: Number(input.observedAt),
    controls: [],
    truncated: input.truncated === true || input.elements.length > 500,
  };
  for (const item of input.elements.slice(0, 500)) {
    const node = fields(item);
    if (
      !node ||
      !visible(node) ||
      typeof node.role !== 'string' ||
      typeof node.ref !== 'string' ||
      !fingerprint(node.fingerprint)
    ) {
      result.truncated = true;
      continue;
    }
    const bounds = position(node.bounds);
    result.controls.push({
      ref: node.ref,
      role: node.role,
      fingerprint: node.fingerprint,
      focused: node.focused === true,
      enabled: node.enabled === true,
      ...(bounds ? { bounds } : {}),
      ...(typeof node.label === 'string' ? { label: node.label.slice(0, 2048) } : {}),
      ...(typeof node.value === 'string' ? { value: node.value.slice(0, 256) } : {}),
      ...(Number.isSafeInteger(node.state) ? { state: Number(node.state) } : {}),
      ...(Number.isSafeInteger(node.selected) ? { selected: Number(node.selected) } : {}),
      ...(Number.isSafeInteger(node.expanded) ? { expanded: Number(node.expanded) } : {}),
      actions: Array.isArray(node.actions) ? node.actions.filter((a): a is string => typeof a === 'string') : [],
    });
    if (node.focused === true) result.focusedRef = node.ref;
  }
  const jpeg = fields(input.screenshot);
  if (
    image &&
    !result.truncated &&
    input.truncated === false &&
    jpeg?.mimeType === 'image/jpeg' &&
    typeof jpeg.data === 'string' &&
    jpeg.data
  )
    result.screenshot = { mimeType: 'image/jpeg', data: jpeg.data };
  return result;
}
export function eraseScreen(screen: LiveScreen) {
  for (const node of screen.controls) {
    node.actions.length = 0;
    node.label = node.value = undefined;
    node.role = node.ref = node.fingerprint = '';
    node.bounds = undefined;
    node.state = node.selected = node.expanded = undefined;
    node.focused = node.enabled = false;
  }
  screen.controls.length = 0;
  if (screen.screenshot) screen.screenshot.data = '';
  delete screen.screenshot;
  delete screen.focusedRef;
  screen.revision = '';
  screen.observedAt = 0;
}

/** Screen data is only borrowed: it is erased when the caller or the grant ends. */
export function lend(screen: LiveScreen, ...ends: AbortSignal[]): LiveScreen {
  const reference = new WeakRef(screen);
  const clear = () => {
    const result = reference.deref();
    if (result) eraseScreen(result);
  };
  AbortSignal.any(ends).addEventListener('abort', clear, { once: true });
  return screen;
}
