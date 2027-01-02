// Snapshot mutable containers without serializing and reparsing the prompt's immutable strings.
export function snapshot(value: unknown, key = ''): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value || 0 : null;
  if (value === undefined || typeof value === 'symbol' || typeof value === 'function') return undefined;
  // Preserve native JSON conversion for custom serializers, boxed primitives and other exotic values.
  if (
    typeof value !== 'object' ||
    typeof Reflect.get(value, 'toJSON') === 'function' ||
    (!Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    return (JSON.parse(JSON.stringify({ [key]: value })) as Record<string, unknown>)[key];
  if (Array.isArray(value)) {
    const result = [];
    for (let i = 0, length = value.length; i < length; i++) result.push(snapshot(value[i], String(i)) ?? null);
    return result;
  }
  const result: Record<string, unknown> = Object.create(null);
  for (const name of Object.keys(value)) {
    const item = snapshot(Reflect.get(value, name), name);
    if (item !== undefined) result[name] = item;
  }
  return result;
}
