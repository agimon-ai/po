import { useLayoutEffect, useReducer, useRef } from 'react';

import { initialCamera, moveCamera } from '../_domain/pov';

export function useStudioPose(workspaceId: string | null, selectedId: string | null, onSelect: (id: string) => void) {
  const [camera, onCamera] = useReducer(moveCamera, initialCamera);
  const floor = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const last = useRef(selectedId);
  useLayoutEffect(() => {
    onCamera('reset');
    last.current = null;
    origin.current = null;
  }, [workspaceId]);
  useLayoutEffect(() => {
    const id = last.current;
    last.current = selectedId;
    if (!id || selectedId) return;
    const trigger = origin.current;
    origin.current = null;
    const frame = requestAnimationFrame(() => {
      const replacement = floor.current?.querySelector<HTMLButtonElement>(
        'button[data-studio-session="' + CSS.escape(id) + '"]',
      );
      const target = trigger?.isConnected
        ? trigger
        : (replacement ?? floor.current?.querySelector<HTMLButtonElement>('[data-studio-crew]'));
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedId]);
  function select(id: string) {
    if (
      !selectedId &&
      document.activeElement instanceof HTMLButtonElement &&
      floor.current?.contains(document.activeElement)
    )
      origin.current = document.activeElement;
    onSelect(id);
  }
  return { camera, onCamera, floor, select };
}
