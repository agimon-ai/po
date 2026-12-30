const MAX_METADATA_DEPTH = 32;
const MAX_METADATA_NODES = 1000;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;

type MetadataStackFrame =
  | { readonly phase: 'enter'; readonly value: unknown; readonly depth: number; readonly path: string }
  | { readonly phase: 'exit'; readonly value: object };

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readSafeDataDescriptor(target: object, key: string | number, label: string): PropertyDescriptor | string {
  if (key === '__proto__') return `${label}: cannot contain "__proto__".`;
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor) return `${label}: sparse or missing property is not allowed.`;
  if (descriptor.get !== undefined || descriptor.set !== undefined) {
    return `${label}: cannot contain accessor properties.`;
  }
  if (!descriptor.enumerable) return `${label}: cannot contain non-enumerable properties.`;
  return descriptor;
}

export function checkPlainObjectKeys(
  value: unknown,
  allowedKeys: ReadonlySet<string> | undefined,
  label: string,
): string | undefined {
  if (!isPlainRecord(value)) return `${label} must be a plain object.`;
  if (Object.getOwnPropertySymbols(value).length > 0) return `${label} cannot contain symbol keys.`;
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptorOrError = readSafeDataDescriptor(value, key, `${label}.${key}`);
    if (typeof descriptorOrError === 'string') return descriptorOrError;
    if (allowedKeys && !allowedKeys.has(key)) return `${label} contains unexpected field "${key}".`;
  }
  return undefined;
}

export function findDeclarativeMetadataError(
  root: unknown,
  rootPath: string,
  options: { readonly rejectUndefinedValues?: boolean } = {},
): string | undefined {
  const rejectUndefinedValues = options.rejectUndefinedValues ?? true;
  const active = new Set<object>();
  const visited = new Set<object>();
  const stack: MetadataStackFrame[] = [{ phase: 'enter', value: root, depth: 0, path: rootPath }];
  let nodes = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;
    if (frame.phase === 'exit') {
      active.delete(frame.value);
      continue;
    }

    const { value, depth, path } = frame;
    if (depth > MAX_METADATA_DEPTH) return `${path}: exceeds maximum nesting depth of ${MAX_METADATA_DEPTH}.`;
    nodes += 1;
    if (nodes > MAX_METADATA_NODES) return `${path}: exceeds maximum metadata node limit of ${MAX_METADATA_NODES}.`;

    if (value === null || typeof value === 'boolean' || typeof value === 'string') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return `${path}: non-finite numbers are not allowed in declarative metadata.`;
      continue;
    }
    if (typeof value === 'function') return `${path}: must be declarative metadata and cannot contain functions.`;
    if (typeof value === 'symbol' || typeof value === 'bigint')
      return `${path}: cannot contain ${typeof value} values.`;
    if (typeof value === 'undefined') {
      if (rejectUndefinedValues) return `${path}: undefined is not allowed in declarative metadata.`;
      continue;
    }

    const isArray = Array.isArray(value);
    if (!isArray && !isPlainRecord(value)) {
      return `${path}: must contain only plain objects, arrays, and JSON primitives.`;
    }
    if (active.has(value)) return `${path}: cannot contain circular references.`;
    if (visited.has(value)) continue;
    if (Object.getOwnPropertySymbols(value).length > 0) return `${path}: cannot contain symbol keys.`;

    if (isArray) {
      if (value.length > MAX_METADATA_NODES - nodes) {
        return `${path}: exceeds maximum metadata node limit of ${MAX_METADATA_NODES}.`;
      }
      for (const name of Object.getOwnPropertyNames(value)) {
        if (name === 'length') continue;
        const index = Number(name);
        if (!ARRAY_INDEX_PATTERN.test(name) || !Number.isSafeInteger(index) || index >= value.length) {
          return `${path}: cannot contain unexpected array property "${name}".`;
        }
      }
      active.add(value);
      visited.add(value);
      stack.push({ phase: 'exit', value });
      for (let i = value.length - 1; i >= 0; i--) {
        const descriptorOrError = readSafeDataDescriptor(value, i, `${path}[${i}]`);
        if (typeof descriptorOrError === 'string') return descriptorOrError;
        stack.push({ phase: 'enter', value: descriptorOrError.value, depth: depth + 1, path: `${path}[${i}]` });
      }
      continue;
    }

    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > MAX_METADATA_NODES - nodes) {
      return `${path}: exceeds maximum metadata node limit of ${MAX_METADATA_NODES}.`;
    }
    active.add(value);
    visited.add(value);
    stack.push({ phase: 'exit', value });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      const childPath = path === '/' ? `/${key}` : `${path}.${key}`;
      const descriptorOrError = readSafeDataDescriptor(value, key, childPath);
      if (typeof descriptorOrError === 'string') return descriptorOrError;
      stack.push({ phase: 'enter', value: descriptorOrError.value, depth: depth + 1, path: childPath });
    }
  }
  return undefined;
}
