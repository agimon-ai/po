import { useCallback, useRef, useState } from 'react';

/**
 * Controlled-or-uncontrolled state, the Radix convention every compound
 * component follows: given `value` the caller owns it, otherwise the
 * component keeps its own copy seeded from `defaultValue`. `onChange` fires
 * either way. The setter keeps one identity, so a context carrying it does not
 * re-render its consumers on every render of the owner.
 */
export function useControllable<T>(
  value: T | undefined,
  defaultValue: T,
  onChange: ((next: T) => void) | undefined,
): [T, (next: T) => void] {
  const [own, setOwn] = useState(defaultValue);
  const current = value === undefined ? own : value;
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const set = useCallback((next: T) => {
    if (latest.current.value === undefined) setOwn(next);
    latest.current.onChange?.(next);
  }, []);
  return [current, set];
}
