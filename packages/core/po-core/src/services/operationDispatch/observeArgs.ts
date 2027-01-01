/** Never calls getters or toJSON, and never traverses a live handle's prototype. */
export function observeArgs(
  args: readonly unknown[],
  strict = false,
  onMissing?: (textLimit: boolean) => void,
): readonly unknown[] {
  let remaining = 2000;
  let characters = 68 * 1024; // An approval can display 64 KiB of exact text plus its surrounding arguments.
  const seen = new Set<object>();
  const missing = (kind: string, textLimit = false): string => {
    onMissing?.(textLimit);
    if (strict) throw new Error(`Invalid operation argument patch: ${kind}`);
    return `[operation:${kind}]`;
  };
  const visit = (value: unknown, depth: number): unknown => {
    if (--remaining < 0 || depth > 8) return missing('limit');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      if (strict && value.startsWith('[operation:')) return missing('observation placeholder');
      if (value.length > characters) return missing('limit', true);
      characters -= value.length;
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'object') return missing(typeof value);
    if (seen.has(value)) return missing('cycle');
    let prototype: unknown;
    try {
      prototype = Object.getPrototypeOf(value);
    } catch {
      return missing('uninspectable');
    }
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return missing('handle');
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const result: unknown[] = [];
        for (const key of Object.keys(value)) {
          if (remaining < 0) {
            missing('limit');
            break;
          }
          if (key.length > characters) {
            missing('limit', true);
            continue;
          }
          characters -= key.length;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          const item = descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1) : missing('accessor');
          Object.defineProperty(result, key, { value: item, enumerable: true, writable: true, configurable: true });
        }
        return result;
      }
      // Plain objects observe shallow short scalars before large strings and nested containers so
      // path/target fields survive oversized payload siblings while keeping original key order.
      const observed = new Map<string, unknown>();
      const deferred: { key: string; descriptor: PropertyDescriptor | undefined }[] = [];
      const orderedKeys: string[] = [];
      for (const key of Object.keys(value)) {
        if (remaining - deferred.length < 0) {
          missing('limit');
          break;
        }
        if (key.length > characters) {
          missing('limit', true);
          continue;
        }
        characters -= key.length;
        orderedKeys.push(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (
          descriptor &&
          'value' in descriptor &&
          (descriptor.value === null ||
            typeof descriptor.value === 'boolean' ||
            (typeof descriptor.value === 'number' && Number.isFinite(descriptor.value)) ||
            (typeof descriptor.value === 'string' && descriptor.value.length <= 4096))
        ) {
          observed.set(key, visit(descriptor.value, depth + 1));
        } else {
          deferred.push({ key, descriptor });
        }
      }
      for (const { key, descriptor } of deferred) {
        const item =
          remaining < 0
            ? missing('limit')
            : descriptor && 'value' in descriptor
              ? visit(descriptor.value, depth + 1)
              : missing('accessor');
        observed.set(key, item);
      }
      const result: Record<string, unknown> = {};
      for (const key of orderedKeys) {
        Object.defineProperty(result, key, {
          value: observed.get(key),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    } catch (error) {
      if (strict) throw error instanceof Error ? error : new Error(String(error));
      return missing('uninspectable');
    } finally {
      seen.delete(value);
    }
  };
  return visit(args, 0) as readonly unknown[];
}
