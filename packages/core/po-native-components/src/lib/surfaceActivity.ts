import { createContext, useContext, useEffect, useState } from 'react';

/** Owned by the native shell, not part of the signed plugin host module map. */
export const SurfaceActivityContext = createContext(true);

export function useSurfaceActivity(isSurfaceActive = true): boolean {
  return useContext(SurfaceActivityContext) && isSurfaceActive;
}

// Optional shell define. Disabling native freeze must not re-enable blurred work.
declare const __PO_DISABLE_SURFACE_FREEZE__: boolean | undefined;

/** Call outside the freeze boundary. Blur commits a live, inactive tree before
 * scheduling freeze. Focus first commits a thawed tree with work still paused. */
export function useSurfaceFreeze(focused: boolean) {
  const disabled = typeof __PO_DISABLE_SURFACE_FREEZE__ !== 'undefined' && __PO_DISABLE_SURFACE_FREEZE__ === true;
  const [frozen, setFrozen] = useState(false);
  useEffect(() => {
    if (focused || disabled) {
      setFrozen(false);
      return;
    }
    const frame = requestAnimationFrame(() => setFrozen(true));
    return () => cancelAnimationFrame(frame);
  }, [focused, disabled]);
  return { freeze: !disabled && !focused && frozen, isSurfaceActive: focused && !frozen };
}
