export type CameraAction = 'left' | 'right' | 'in' | 'out' | 'reset';
export const zoomRange = { min: 0.4, max: 3 };
export const initialCamera = { angle: 0, zoom: 1 };

export function moveCamera(camera: typeof initialCamera, action: CameraAction | number) {
  if (action === 'reset') return initialCamera;
  if (action === 'in' || action === 'out') {
    const steps = [zoomRange.min, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.45, 1.7, 2, 2.3, 2.65, zoomRange.max];
    const zoom =
      action === 'in'
        ? (steps.find((n) => n > camera.zoom) ?? zoomRange.max)
        : (steps.reverse().find((n) => n < camera.zoom) ?? zoomRange.min);
    return { ...camera, zoom };
  }
  const delta = typeof action === 'number' ? action : ((action === 'left' ? -1 : 1) * Math.PI) / 12;
  return { ...camera, angle: camera.angle + delta };
}

export function cameraKey(event: {
  key: string;
  isComposing: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}): CameraAction | undefined {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
  switch (event.key.toLowerCase()) {
    case 'arrowleft':
      return 'left';
    case 'arrowright':
      return 'right';
    case '+':
    case '=':
    case 'arrowup':
      return 'in';
    case '-':
    case 'arrowdown':
      return 'out';
    case 'r':
    case 'home':
      return 'reset';
    default:
      return undefined;
  }
}

export function motionDuration(preference: 'system' | 'reduced' | 'full', systemReduced: boolean) {
  return preference === 'reduced' || (preference === 'system' && systemReduced) ? 0 : 280;
}
